const EXCLUDED_ATTEMPT_TYPES = new Set([
  'REFUND',
  'VOID',
  'VOID_CAPTURE',
  'VOID_AUTHORIZATION',
]);

/**
 * Shared MongoDB filter defining which payment documents are visible on the dashboard.
 * Kept in one place so payment listing and bank sync agree on whether an order is visible.
 */
function buildDashboardVisibilityFilter(tenant) {
  const filter = {
    // Only include docs that actually have a paymentStatus
    paymentStatus: { $exists: true, $nin: [null, ''] },

    // Only show docs with an email value
    email: { $exists: true, $nin: [null, ''] },
  };

  // Apply cron:true restriction only for malkey tenant
  if (String(tenant || '').toLowerCase() === 'malkey') {
    filter.cron = true;
  }

  return filter;
}

function toPositiveNumber(val) {
  if (val === null || val === undefined || val === '') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Resolve the authoritative transaction amount for a payment document.
 * Prefer the per-transaction amount from the latest successful PAYMENT/CAPTURE attempt
 * (`a.amount` / `a.transaction.amount`) over a potentially stale top-level `doc.amount`,
 * and only fall back to cumulative order-level `order.totalCapturedAmount` when no
 * per-transaction amount is available (so separate payments sharing an `orderId`, e.g.
 * 9,800 + 10,000 = 19,800, display their individual amounts instead of the combined total).
 */
function resolveEffectiveAmount(doc) {
  if (!doc) return 0;

  const attempts = Array.isArray(doc.attempts) ? doc.attempts : [];
  const docAmt = toPositiveNumber(doc.amount);

  // Priority 1: Latest successful PAYMENT / CAPTURE attempt's own transaction amount
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    const type = String(a?.type || '').toUpperCase();
    const result = String(a?.finalResult || '').toUpperCase();

    if ((type === 'PAYMENT' || type === 'CAPTURE') && result === 'SUCCESS') {
      const resolved =
        toPositiveNumber(a?.amount) ||
        toPositiveNumber(a?.transaction?.amount) ||
        docAmt ||
        toPositiveNumber(a?.order?.totalCapturedAmount) ||
        toPositiveNumber(a?.order?.amount);
      if (resolved > 0) return resolved;
    }
  }

  // Priority 2: Document top-level amount (per-transaction)
  if (docAmt > 0) return docAmt;

  // Priority 3: Latest non-refund/non-void attempt amount or captured order total
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    const type = String(a?.type || '').toUpperCase();
    if (EXCLUDED_ATTEMPT_TYPES.has(type)) continue;

    const resolved =
      toPositiveNumber(a?.amount) ||
      toPositiveNumber(a?.transaction?.amount) ||
      toPositiveNumber(a?.order?.totalCapturedAmount) ||
      toPositiveNumber(a?.order?.amount);
    if (resolved > 0) return resolved;
  }

  // Fallback: Document top-level amount
  const rawDocAmt = Number(doc.amount);
  return Number.isFinite(rawDocAmt) ? rawDocAmt : 0;
}

/**
 * MongoDB aggregation stage mirroring resolveEffectiveAmount(doc) so table rows,
 * sorting by amount, and total amount stats all use the same authoritative amount.
 */
const ADD_EFFECTIVE_AMOUNT_STAGE = {
  $addFields: {
    amount: {
      $let: {
        vars: {
          attemptsArr: {
            $cond: [{ $isArray: '$attempts' }, '$attempts', []],
          },
          docAmount: {
            $convert: { input: '$amount', to: 'double', onError: 0, onNull: 0 },
          },
        },
        in: {
          $let: {
            vars: {
              successPaymentAttempts: {
                $filter: {
                  input: '$$attemptsArr',
                  as: 'a',
                  cond: {
                    $and: [
                      {
                        $in: [
                          { $toUpper: { $ifNull: ['$$a.type', ''] } },
                          ['PAYMENT', 'CAPTURE'],
                        ],
                      },
                      {
                        $eq: [
                          { $toUpper: { $ifNull: ['$$a.finalResult', ''] } },
                          'SUCCESS',
                        ],
                      },
                    ],
                  },
                },
              },
              fallbackAttempts: {
                $filter: {
                  input: '$$attemptsArr',
                  as: 'a',
                  cond: {
                    $and: [
                      {
                        $not: [
                          {
                            $in: [
                              { $toUpper: { $ifNull: ['$$a.type', ''] } },
                              ['REFUND', 'VOID', 'VOID_CAPTURE', 'VOID_AUTHORIZATION'],
                            ],
                          },
                        ],
                      },
                      {
                        $or: [
                          {
                            $gt: [
                              {
                                $convert: {
                                  input: '$$a.amount',
                                  to: 'double',
                                  onError: 0,
                                  onNull: 0,
                                },
                              },
                              0,
                            ],
                          },
                          {
                            $gt: [
                              {
                                $convert: {
                                  input: '$$a.transaction.amount',
                                  to: 'double',
                                  onError: 0,
                                  onNull: 0,
                                },
                              },
                              0,
                            ],
                          },
                          {
                            $gt: [
                              {
                                $convert: {
                                  input: '$$a.order.totalCapturedAmount',
                                  to: 'double',
                                  onError: 0,
                                  onNull: 0,
                                },
                              },
                              0,
                            ],
                          },
                          {
                            $gt: [
                              {
                                $convert: {
                                  input: '$$a.order.amount',
                                  to: 'double',
                                  onError: 0,
                                  onNull: 0,
                                },
                              },
                              0,
                            ],
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            },
            in: {
              $let: {
                vars: {
                  latestSuccessPayment: { $arrayElemAt: ['$$successPaymentAttempts', -1] },
                  latestFallback: { $arrayElemAt: ['$$fallbackAttempts', -1] },
                },
                in: {
                  $let: {
                    vars: {
                      p1Amount: {
                        $convert: {
                          input: '$$latestSuccessPayment.amount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                      p1TxAmount: {
                        $convert: {
                          input: '$$latestSuccessPayment.transaction.amount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                      p1Captured: {
                        $convert: {
                          input: '$$latestSuccessPayment.order.totalCapturedAmount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                      p1OrderAmount: {
                        $convert: {
                          input: '$$latestSuccessPayment.order.amount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                      p3Amount: {
                        $convert: {
                          input: '$$latestFallback.amount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                      p3TxAmount: {
                        $convert: {
                          input: '$$latestFallback.transaction.amount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                      p3Captured: {
                        $convert: {
                          input: '$$latestFallback.order.totalCapturedAmount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                      p3OrderAmount: {
                        $convert: {
                          input: '$$latestFallback.order.amount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                    },
                    in: {
                      $cond: [
                        { $gt: ['$$p1Amount', 0] },
                        '$$p1Amount',
                        {
                          $cond: [
                            { $gt: ['$$p1TxAmount', 0] },
                            '$$p1TxAmount',
                            {
                              $cond: [
                                { $gt: ['$$docAmount', 0] },
                                '$$docAmount',
                                {
                                  $cond: [
                                    { $gt: ['$$p1Captured', 0] },
                                    '$$p1Captured',
                                    {
                                      $cond: [
                                        { $gt: ['$$p1OrderAmount', 0] },
                                        '$$p1OrderAmount',
                                        {
                                          $cond: [
                                            { $gt: ['$$p3Amount', 0] },
                                            '$$p3Amount',
                                            {
                                              $cond: [
                                                { $gt: ['$$p3TxAmount', 0] },
                                                '$$p3TxAmount',
                                                {
                                                  $cond: [
                                                    { $gt: ['$$p3Captured', 0] },
                                                    '$$p3Captured',
                                                    {
                                                      $cond: [
                                                        { $gt: ['$$p3OrderAmount', 0] },
                                                        '$$p3OrderAmount',
                                                        '$$docAmount',
                                                      ],
                                                    },
                                                  ],
                                                },
                                              ],
                                            },
                                          ],
                                        },
                                      ],
                                    },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

const POST_PAYMENT_GHOST_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour
const CREATED_AFTER_PAYMENT_TOLERANCE_MS = 60 * 1000; // 1 minute

/**
 * MongoDB aggregation stages that:
 * 1. Exclude post-payment ghost copies (non-bankSynced SUCCESS docs whose `createdAt`
 *    is more than 1 hour AFTER the actual bank payment timestamp — e.g. a later checkout
 *    session that reused an already-captured `orderId` and had the old SUCCESS result
 *    copied onto it by the cron job).
 * 2. Deduplicate strictly by normalized string `orderId`, preferring:
 *    refunded docs -> SUCCESS docs -> sessions created before/at payment time -> newest createdAt.
 * 3. Strip temporary internal helper fields from the output documents.
 */
function buildCanonicalOrderPipelineStages(matchFilter) {
  return [
    { $match: matchFilter },
    {
      $addFields: {
        __hasRefund: {
          $cond: [
            {
              $or: [
                {
                  $gt: [
                    {
                      $convert: {
                        input: '$latestTotalRefunded',
                        to: 'double',
                        onError: 0,
                        onNull: 0,
                      },
                    },
                    0,
                  ],
                },
                {
                  $gt: [
                    {
                      $size: {
                        $filter: {
                          input: { $objectToArray: '$$ROOT' },
                          as: 'field',
                          cond: { $regexMatch: { input: '$$field.k', regex: /^refund-\d+$/ } },
                        },
                      },
                    },
                    0,
                  ],
                },
              ],
            },
            1,
            0,
          ],
        },
        __isSuccess: {
          $cond: [
            { $eq: [{ $toUpper: { $ifNull: ['$paymentStatus', ''] } }, 'SUCCESS'] },
            1,
            0,
          ],
        },
        __isBankSynced: {
          $or: [
            { $eq: ['$bankSynced', true] },
            { $eq: ['$copiedFromBank', true] },
            { $eq: ['$isBankSync', true] },
          ],
        },
        __paymentDeltaMs: {
          $let: {
            vars: {
              createdDate: {
                $convert: { input: '$createdAt', to: 'date', onError: null, onNull: null },
              },
              updatedDate: {
                $convert: { input: '$updatedAt', to: 'date', onError: null, onNull: null },
              },
              successPayAttempts: {
                $filter: {
                  input: { $cond: [{ $isArray: '$attempts' }, '$attempts', []] },
                  as: 'a',
                  cond: {
                    $and: [
                      {
                        $in: [
                          { $toUpper: { $ifNull: ['$$a.type', ''] } },
                          ['PAYMENT', 'CAPTURE'],
                        ],
                      },
                      {
                        $eq: [
                          { $toUpper: { $ifNull: ['$$a.finalResult', ''] } },
                          'SUCCESS',
                        ],
                      },
                    ],
                  },
                },
              },
            },
            in: {
              $let: {
                vars: {
                  latestPay: { $arrayElemAt: ['$$successPayAttempts', -1] },
                },
                in: {
                  $let: {
                    vars: {
                      attemptTime: {
                        $ifNull: [
                          {
                            $convert: {
                              input: '$$latestPay.timeOfRecord',
                              to: 'date',
                              onError: null,
                              onNull: null,
                            },
                          },
                          {
                            $convert: {
                              input: '$$latestPay.timeOfLastUpdate',
                              to: 'date',
                              onError: null,
                              onNull: null,
                            },
                          },
                        ],
                      },
                    },
                    in: {
                      $let: {
                        vars: {
                          paymentTime: { $ifNull: ['$$attemptTime', '$$updatedDate'] },
                        },
                        in: {
                          $cond: [
                            {
                              $and: [
                                { $ne: ['$$createdDate', null] },
                                { $ne: ['$$paymentTime', null] },
                              ],
                            },
                            { $subtract: ['$$createdDate', '$$paymentTime'] },
                            null,
                          ],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      $match: {
        $nor: [
          {
            __isSuccess: 1,
            __isBankSynced: false,
            __paymentDeltaMs: { $gt: POST_PAYMENT_GHOST_THRESHOLD_MS },
          },
        ],
      },
    },
    {
      $addFields: {
        __isCreatedAfterPayment: {
          $cond: [
            {
              $and: [
                { $eq: ['$__isSuccess', 1] },
                { $eq: ['$__isBankSynced', false] },
                { $ne: ['$__paymentDeltaMs', null] },
                { $gt: ['$__paymentDeltaMs', CREATED_AFTER_PAYMENT_TOLERANCE_MS] },
              ],
            },
            1,
            0,
          ],
        },
      },
    },
    {
      $sort: {
        __hasRefund: -1,
        __isSuccess: -1,
        __isCreatedAfterPayment: 1,
        createdAt: -1,
        _id: -1,
      },
    },
    {
      $group: {
        _id: {
          $ifNull: [
            {
              $convert: {
                input: '$orderId',
                to: 'string',
                onError: '$orderId',
                onNull: null,
              },
            },
            '$_id',
          ],
        },
        doc: { $first: '$$ROOT' },
      },
    },
    { $replaceRoot: { newRoot: '$doc' } },
    {
      $project: {
        __hasRefund: 0,
        __isSuccess: 0,
        __isBankSynced: 0,
        __paymentDeltaMs: 0,
        __isCreatedAfterPayment: 0,
      },
    },
  ];
}

function toValidDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

function getDocPaymentDeltaMs(doc) {
  const createdDate = toValidDate(doc?.createdAt);
  if (!createdDate) return null;

  const attempts = Array.isArray(doc?.attempts) ? doc.attempts : [];
  let attemptTime = null;
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    const type = String(a?.type || '').toUpperCase();
    const result = String(a?.finalResult || '').toUpperCase();
    if ((type === 'PAYMENT' || type === 'CAPTURE') && result === 'SUCCESS') {
      attemptTime = toValidDate(a?.timeOfRecord) || toValidDate(a?.timeOfLastUpdate);
      if (attemptTime) break;
    }
  }

  const paymentTime = attemptTime || toValidDate(doc?.updatedAt);
  if (!paymentTime) return null;
  return createdDate.getTime() - paymentTime.getTime();
}

/**
 * Pick the canonical payment document among multiple documents sharing the same orderId,
 * mirroring buildCanonicalOrderPipelineStages().
 */
function pickCanonicalOrderDoc(docs) {
  if (!Array.isArray(docs) || docs.length === 0) return null;

  const scored = docs.map((doc) => {
    const hasRefund =
      toPositiveNumber(doc?.latestTotalRefunded) > 0 ||
      Object.keys(doc || {}).some((k) => /^refund-\d+$/.test(k))
        ? 1
        : 0;
    const isSuccess = String(doc?.paymentStatus || '').toUpperCase() === 'SUCCESS' ? 1 : 0;
    const isBankSynced = !!(doc?.bankSynced || doc?.copiedFromBank || doc?.isBankSync);
    const deltaMs = getDocPaymentDeltaMs(doc);
    const isPostPaymentGhost =
      isSuccess === 1 && !isBankSynced && deltaMs !== null && deltaMs > POST_PAYMENT_GHOST_THRESHOLD_MS;
    const isCreatedAfterPayment =
      isSuccess === 1 && !isBankSynced && deltaMs !== null && deltaMs > CREATED_AFTER_PAYMENT_TOLERANCE_MS
        ? 1
        : 0;
    const createdMs = toValidDate(doc?.createdAt)?.getTime() || 0;
    const idStr = String(doc?._id || '');

    return {
      doc,
      hasRefund,
      isSuccess,
      isPostPaymentGhost,
      isCreatedAfterPayment,
      createdMs,
      idStr,
    };
  });

  const nonGhosts = scored.filter((item) => !item.isPostPaymentGhost);
  const candidates = nonGhosts.length > 0 ? nonGhosts : scored;

  candidates.sort((a, b) => {
    if (b.hasRefund !== a.hasRefund) return b.hasRefund - a.hasRefund;
    if (b.isSuccess !== a.isSuccess) return b.isSuccess - a.isSuccess;
    if (a.isCreatedAfterPayment !== b.isCreatedAfterPayment) {
      return a.isCreatedAfterPayment - b.isCreatedAfterPayment;
    }
    if (b.createdMs !== a.createdMs) return b.createdMs - a.createdMs;
    return b.idStr.localeCompare(a.idStr);
  });

  return candidates[0]?.doc || null;
}

module.exports = {
  buildDashboardVisibilityFilter,
  resolveEffectiveAmount,
  ADD_EFFECTIVE_AMOUNT_STAGE,
  buildCanonicalOrderPipelineStages,
  pickCanonicalOrderDoc,
};
