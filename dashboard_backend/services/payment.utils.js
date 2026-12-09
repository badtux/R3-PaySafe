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

module.exports = {
  buildDashboardVisibilityFilter,
  resolveEffectiveAmount,
  ADD_EFFECTIVE_AMOUNT_STAGE,
};
