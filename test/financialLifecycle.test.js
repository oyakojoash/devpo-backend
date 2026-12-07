const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { createOrderRefund } = require('../services/orderRefundService');
const { requestPayout, transitionPayout } = require('../services/affiliatePayoutService');
const { merchantFinancialSummary, dvepoCommissionSummary } = require('../services/financialReportingService');
const { makeEarningsAvailable, voidAffiliateEarnings } = require('../services/orderFinancialService');
const { recordReferralAttribution, ATTRIBUTION_WINDOW_MS } = require('../services/affiliateAttributionService');
const subscriptionService = require('../services/merchantSubscriptionService');

const oid = () => new mongoose.Types.ObjectId();
const query = (value) => ({ session() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => value, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const session = { async withTransaction(work) { await work(); }, async endSession() {} };

function refundModels({ paidAffiliate = false } = {}) {
  const orderId = oid();
  const merchantId = oid();
  const affiliateId = oid();
  const line = {
    _id: oid(), productId: oid(), name: 'Item', price: 100, quantity: 3, refundedQuantity: 0,
    refundedAmountKsh: 0, refundedCommissionKsh: 0, refundedAffiliateKsh: 0, refundedDvepoKsh: 0,
    commissionSnapshot: { affiliate: affiliateId, referral: oid(), merchant: merchantId, product: oid(),
      commissionKsh: 90, affiliateKsh: 54, dvepoKsh: 36 },
  };
  const order = { _id: orderId, products: [line], merchantGroups: [{ merchant: merchantId, productIndexes: [0], paymentReceivedAt: new Date() }], statusHistory: [], async save() { return this; } };
  const earnings = [{ _id: oid(), affiliate: affiliateId, order: orderId, orderLineId: line._id, grossAmountKsh: 54,
    payableAmountKsh: 54, refundAmountKsh: 0, availableAmountKsh: paidAffiliate ? 0 : 54,
    reservedAmountKsh: 0, paidAmountKsh: paidAffiliate ? 54 : 0, recoveryAmountKsh: 0,
    status: paidAffiliate ? 'paid' : 'available', history: [], async save() { return this; } }];
  const refunds = [];
  const accounts = [];
  const OrderModel = { findById() { return query(order); } };
  const RefundModel = {
    findOne(filter) { return query(refunds.find((item) => item.order.toString() === filter.order.toString() && item.idempotencyKey === filter.idempotencyKey) || null); },
    async create(rows) { const created = rows.map((row) => ({ _id: oid(), ...row })); refunds.push(...created); return created; },
  };
  const EarningModel = { findOne(filter) { return query(earnings.find((item) => item.order.toString() === filter.order.toString() && item.orderLineId.toString() === filter.orderLineId.toString()) || null); } };
  const AccountModel = {
    findOneAndUpdate(filter, update) {
      let account = accounts.find((item) => item.affiliate.toString() === filter.affiliate.toString());
      if (!account) { account = { affiliate: filter.affiliate, recoveryBalanceKsh: 0, history: [], async save() {} }; accounts.push(account); }
      account.recoveryBalanceKsh += update.$inc.recoveryBalanceKsh;
      account.history.push(update.$push.history);
      return query(account);
    },
  };
  return { orderId, merchantId, line, earnings, refunds, accounts, OrderModel, RefundModel, EarningModel, AccountModel };
}

test('partial refunds reverse cumulative commission and affiliate shares without rounding drift', async () => {
  const models = refundModels();
  for (let index = 0; index < 3; index += 1) {
    const refund = await createOrderRefund(models.orderId, oid(), {
      lines: [{ orderLineId: models.line._id, quantity: 1 }], reason: 'Return', idempotencyKey: `refund-key-0000000${index}`,
    }, { ...models, session, now: new Date(2026, 0, index + 1) });
    assert.equal(refund.lines[0].commissionKsh, 30);
    assert.equal(refund.lines[0].affiliateKsh, 18);
    assert.equal(refund.lines[0].dvepoKsh, 12);
  }
  assert.equal(models.line.refundedCommissionKsh, 90);
  assert.equal(models.line.refundedAffiliateKsh, 54);
  assert.equal(models.line.refundedDvepoKsh, 36);
  const retry = await createOrderRefund(models.orderId, oid(), {
    lines: [{ orderLineId: models.line._id, quantity: 1 }], reason: 'Return', idempotencyKey: 'refund-key-00000002',
  }, { ...models, session });
  assert.equal(retry._id, models.refunds[2]._id);
  await assert.rejects(createOrderRefund(models.orderId, oid(), {
    lines: [{ orderLineId: models.line._id, quantity: 1 }], reason: 'Excess', idempotencyKey: 'refund-excess-0000001',
  }, { ...models, session }), /exceeds the refundable/);
});

test('refund after affiliate payout records a recoverable negative balance for future earnings', async () => {
  const models = refundModels({ paidAffiliate: true });
  await createOrderRefund(models.orderId, oid(), {
    lines: [{ orderLineId: models.line._id, quantity: 1 }], reason: 'Partial return', idempotencyKey: 'refund-paid-0000001',
  }, { ...models, session });
  assert.equal(models.earnings[0].payableAmountKsh, 36);
  assert.equal(models.earnings[0].recoveryAmountKsh, 18);
  assert.equal(models.accounts[0].recoveryBalanceKsh, 18);
});

test('affiliate payout reserves available earnings and only marks paid after admin completion', async () => {
  const affiliate = oid();
  const earning = { _id: oid(), affiliate, status: 'available', availableAmountKsh: 50, reservedAmountKsh: 0, paidAmountKsh: 0,
    history: [], async save() { return this; } };
  const payouts = [];
  const EarningModel = { find() { return { sort() { return this; }, session() { return this; }, then(resolve) { resolve([earning]); } }; }, findById(id) { return query(earning._id.toString() === id.toString() ? earning : null); } };
  const PayoutModel = {
    findOne(filter) { return query(payouts.find((row) => row.affiliate.toString() === filter.affiliate.toString() && row.idempotencyKey === filter.idempotencyKey) || null); },
    async create(rows) { const created = rows.map((row) => ({ _id: oid(), ...row, async save() { return this; } })); payouts.push(...created); return created; },
    findById(id) { return query(payouts.find((row) => row._id.toString() === id.toString()) || null); },
  };
  const payout = await requestPayout(affiliate, 30, 'payout-key-00000001', { EarningModel, PayoutModel, session });
  const repeatedPayout = await requestPayout(affiliate, 30, 'payout-key-00000001', { EarningModel, PayoutModel, session });
  assert.equal(repeatedPayout._id, payout._id);
  await assert.rejects(requestPayout(affiliate, 21, 'payout-key-00000002', { EarningModel, PayoutModel, session }), /exceeds your available balance/);
  assert.equal(earning.availableAmountKsh, 20);
  assert.equal(earning.reservedAmountKsh, 30);
  assert.equal(earning.status, 'payout_pending');
  await transitionPayout(payout._id, 'approve', oid(), undefined, { EarningModel, PayoutModel, session });
  assert.equal(earning.paidAmountKsh, 0);
  await transitionPayout(payout._id, 'complete', oid(), 'local-ledger-ref', { EarningModel, PayoutModel, session });
  assert.equal(earning.paidAmountKsh, 30);
  assert.equal(payout.status, 'paid');
  await assert.rejects(transitionPayout(payout._id, 'complete', oid(), 'duplicate-ref', { EarningModel, PayoutModel, session }), /cannot transition from paid/);
});

test('financial summaries separate affiliate commission from direct sales and exclude subscription billing', async () => {
  const merchant = oid();
  const line = { price: 100, quantity: 1, refundedAmountKsh: 10, refundedCommissionKsh: 3,
    refundedDvepoKsh: 1, commissionSnapshot: { merchant, merchantName: 'Shop', commissionableAmountKsh: 100,
      commissionKsh: 30, affiliateKsh: 18, dvepoKsh: 12, subscriptionPlan: 'free' } };
  const direct = { price: 50, quantity: 1 };
  const orders = [{ createdAt: new Date(), products: [line, direct], merchantGroups: [{ merchant, productIndexes: [0, 1], paymentReceivedAt: new Date() }] }];
  const OrderModel = { find() { return { sort() { return this; }, lean: async () => orders }; } };
  const EarningModel = { find() { return query([]); } };
  const PayoutModel = { find() { return query([]); } };
  const RefundModel = { find() { return { sort() { return this; }, lean: async () => [] }; } };
  const merchantReport = await merchantFinancialSummary(merchant, {}, { OrderModel, EarningModel, RefundModel });
  assert.equal(merchantReport.grossProductSalesKsh, 150);
  assert.equal(merchantReport.directSalesKsh, 50);
  assert.equal(merchantReport.affiliateAttributedSalesKsh, 100);
  assert.equal(merchantReport.netMerchantEarningsKsh, 113);
  const platformReport = await dvepoCommissionSummary({}, { OrderModel, EarningModel, PayoutModel, RefundModel });
  assert.equal(platformReport.dvepoRetainedCommissionKsh, 12);
  assert.equal(platformReport.netCommissionRevenueKsh, 11);
  assert.equal('subscriptionRevenueKsh' in platformReport, false);
});

test('verified order receipt releases earnings and offsets any affiliate refund recovery first', async () => {
  const earning = { affiliate: oid(), payableAmountKsh: 54, recoveryAppliedKsh: 0, availableAmountKsh: 0,
    reservedAmountKsh: 0, paidAmountKsh: 0, status: 'pending', history: [], async save() { return this; } };
  const account = { recoveryBalanceKsh: 20, history: [], async save() { return this; } };
  const EarningModel = { find() { return query([earning]); } };
  const AccountModel = { findOneAndUpdate() { return query(account); } };
  await makeEarningsAvailable(oid(), oid(), { EarningModel, AccountModel, now: new Date() });
  assert.equal(earning.status, 'available');
  assert.equal(earning.availableAmountKsh, 34);
  assert.equal(earning.recoveryAppliedKsh, 20);
  assert.equal(account.recoveryBalanceKsh, 0);
});

test('cancelled merchant orders void pending affiliate earnings', async () => {
  const earning = { payableAmountKsh: 12, status: 'pending', history: [], async save() { return this; } };
  const EarningModel = { find() { return query([earning]); } };
  await voidAffiliateEarnings(oid(), oid(), { EarningModel });
  assert.equal(earning.status, 'void');
  assert.equal(earning.history[0].amountKsh, 12);
});

test('referral attribution validates relationships and records a rolling 30-day last touch', async () => {
  const customer = oid();
  const affiliate = oid();
  const merchant = oid();
  const productId = oid();
  const referralId = oid();
  const promotionId = oid();
  const now = new Date('2026-06-01T00:00:00.000Z');
  const saved = { customer, product: productId, merchant, affiliate, referral: referralId,
    recordedAt: now, expiresAt: new Date(now.getTime() + ATTRIBUTION_WINDOW_MS), history: [] };
  const ReferralModel = { findOne() { return query({ _id: referralId, affiliate, product: productId, affiliatePromotion: promotionId }); } };
  const PromotionModel = { findById() { return query({ _id: promotionId, affiliate, product: productId, status: 'active' }); } };
  const ProductModel = { findById() { return query({ _id: productId, merchant, model: 'retail', status: 'active', archivedAt: null, affiliatePromotionEnabled: true }); } };
  const AffiliateModel = { findById() { return { select() { return this; }, lean: async () => ({ _id: affiliate, status: 'active' }) }; } };
  const AttributionModel = {
    findOne() { return query(null); },
    findOneAndUpdate() { return { lean: async () => saved }; },
  };
  const attributionEvents = [];
  const AttributionEventModel = { async create(event) { attributionEvents.push(event); return event; } };
  const result = await recordReferralAttribution(customer, 'P-abcdefghijklmnop', {
    AttributionModel, ReferralModel, PromotionModel, ProductModel, AffiliateModel, AttributionEventModel, now,
  });
  assert.equal(result.expiresAt.getTime() - now.getTime(), ATTRIBUTION_WINDOW_MS);
  assert.equal(String(result.affiliate), String(affiliate));
  assert.equal(attributionEvents.length, 1);
  assert.equal(attributionEvents[0].action, 'attributed');
  assert.equal(String(attributionEvents[0].customer), String(customer));
  assert.equal(attributionEvents[0].email, undefined);
  await assert.rejects(recordReferralAttribution(customer, 'invalid', { AttributionModel, ReferralModel, PromotionModel, ProductModel, AffiliateModel, AttributionEventModel, now }), /Invalid referral code/);
  assert.equal(attributionEvents.length, 1);
});

test('pending subscription payments can become failed or expired only once', async () => {
  const payment = { _id: oid(), status: 'pending' };
  const PaymentModel = {
    async findOneAndUpdate(filter, update) {
      if (payment.status !== filter.status) return null;
      Object.assign(payment, update.$set);
      return payment;
    },
    async findById() { return payment; },
  };
  const now = new Date();
  const failed = await subscriptionService.transitionPendingPayment(payment._id, 'failed', { PaymentModel, now });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failedAt, now);
  await assert.rejects(subscriptionService.transitionPendingPayment(payment._id, 'expired', { PaymentModel, now }), /cannot transition from failed/);
});

test('verified subscription activation rejects mismatched amounts and unknown plans', async () => {
  const activationSession = { async withTransaction(work) { await work(); }, async endSession() {} };
  for (const payment of [
    { _id: oid(), status: 'verified', plan: 'growth', amountKsh: 1, paymentReference: 'provider-1' },
    { _id: oid(), status: 'verified', plan: 'unknown', amountKsh: 300, paymentReference: 'provider-2' },
  ]) {
    const PaymentModel = { findOne() { return query(payment); } };
    await assert.rejects(subscriptionService.activatePaidPlanAfterVerifiedPayment(payment._id, {
      PaymentModel, SubscriptionModel: {}, session: activationSession,
    }), /match the configured plan|Invalid subscription plan/);
  }
});
