const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAffiliateFinancialsRouter } = require('../routes/affiliateFinancials');

test('affiliate financial summary exposes recovered amounts and outstanding recovery balance', async () => {
  const affiliateId = 'affiliate-1';
  const earnings = [{ status: 'pending', payableAmountKsh: 20, availableAmountKsh: 0, reservedAmountKsh: 0,
    paidAmountKsh: 0, refundAmountKsh: 5, recoveryAppliedKsh: 3 }];
  const router = createAffiliateFinancialsRouter({
    protect(req, _res, next) { req.affiliate = { _id: affiliateId }; next(); },
    EarningModel: { find() { return { sort() { return this; }, lean: async () => earnings }; } },
    PayoutModel: { find() { return { sort() { return this; }, lean: async () => [] }; } },
    AccountModel: { findOne() { return { lean: async () => ({ recoveryBalanceKsh: 7 }) }; } },
  });
  const layer = router.stack.find((item) => item.route?.path === '/' && item.route.methods.get);
  const req = { query: {}, affiliate: null };
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  for (const handler of layer.route.stack) await handler.handle(req, res, (error) => { if (error) throw error; });
  assert.equal(res.body.summary.pendingKsh, 20);
  assert.equal(res.body.summary.refundedKsh, 5);
  assert.equal(res.body.summary.recoveredKsh, 3);
  assert.equal(res.body.summary.recoveryBalanceKsh, 7);
});
