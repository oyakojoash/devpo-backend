const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculateMerchantCommission, calculateProportionalReversal } = require('../services/commissionAccounting');
const { applyCommissionSnapshots } = require('../services/orderFinancialService');
const { PLANS } = require('../services/merchantSubscriptionService');
const Order = require('../models/Order');

test('commission calculator applies each subscription rate and splits rounded commission 60/40', () => {
  for (const [plan, expectedCommission] of [['free', 30], ['growth', 20], ['premium', 10]]) {
    const [line] = calculateMerchantCommission([{ price: 100, quantity: 1 }], PLANS[plan].commissionRate);
    assert.equal(line.commissionKsh, expectedCommission);
    assert.equal(line.affiliateKsh, Math.round(expectedCommission * 0.6));
    assert.equal(line.dvepoKsh, expectedCommission - Math.round(expectedCommission * 0.6));
  }
});

test('commission uses cumulative merchant rounding instead of rounding every line independently', () => {
  const lines = calculateMerchantCommission([{ price: 1, quantity: 1 }, { price: 1, quantity: 1 }], 0.3);
  assert.deepEqual(lines.map((line) => line.commissionKsh), [0, 1]);
  assert.equal(lines.reduce((sum, line) => sum + line.commissionKsh, 0), 1);
});

test('commission snapshots use subscription rate only for a validated affiliate-attributed merchant line', async () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const attributed = { affiliate: 'affiliate-1', referral: 'referral-1', recordedAt: now };
  const lines = [
    { _id: 'line-1', productId: 'product-1', name: 'Eligible', price: 100, quantity: 1, sourceType: 'merchantProduct', ownerType: 'merchant', ownerId: 'merchant-1', currency: 'KES' },
    { _id: 'line-2', productId: 'product-2', name: 'Direct', price: 100, quantity: 1, sourceType: 'merchantProduct', ownerType: 'merchant', ownerId: 'merchant-1', currency: 'KES' },
    { _id: 'line-3', productId: 'vendor-product', name: 'Vendor', price: 100, quantity: 1, sourceType: 'product', ownerType: 'vendor', ownerId: 'vendor-1', currency: 'KES' },
  ];
  await applyCommissionSnapshots(lines, 'customer-1', {
    now, orderId: 'order-1',
    AttributionLookup: async (_customer, productId) => productId === 'product-1' ? attributed : null,
    getEffective: async () => ({ plan: { id: 'growth', commissionRate: 0.2 } }),
    MerchantModel: { findById() { return { select() { return this; }, lean: async () => ({ name: 'Merchant One' }) }; } },
  });
  assert.equal(lines[0].commissionSnapshot.commissionKsh, 20);
  assert.equal(lines[0].commissionSnapshot.affiliateKsh, 12);
  assert.equal(lines[0].commissionSnapshot.dvepoKsh, 8);
  assert.equal(lines[0].commissionSnapshot.subscriptionPlan, 'growth');
  assert.equal(lines[0].commissionSnapshot.order, 'order-1');
  assert.equal(lines[0].commissionSnapshot.orderLine, 'line-1');
  assert.equal(lines[0].affiliateAttribution.affiliate, 'affiliate-1');
  assert.equal(lines[1].commissionSnapshot, undefined);
  assert.equal(lines[2].commissionSnapshot, undefined);
});

test('multi-merchant affiliate lines use separate effective plans and immutable historical snapshot fields', async () => {
  const lines = [
    { _id: 'line-a', productId: 'product-a', name: 'A', price: 100, quantity: 1, sourceType: 'merchantProduct', ownerType: 'merchant', ownerId: 'merchant-a' },
    { _id: 'line-b', productId: 'product-b', name: 'B', price: 100, quantity: 1, sourceType: 'merchantProduct', ownerType: 'merchant', ownerId: 'merchant-b' },
  ];
  await applyCommissionSnapshots(lines, 'customer', {
    orderId: 'order', now: new Date(),
    AttributionLookup: async (_customer, productId) => ({ affiliate: `affiliate-${productId}`, referral: `ref-${productId}`, recordedAt: new Date() }),
    getEffective: async (merchant) => ({ plan: { id: merchant === 'merchant-a' ? 'free' : 'premium', commissionRate: merchant === 'merchant-a' ? 0.3 : 0.1 } }),
    MerchantModel: { findById(merchant) { return { select() { return this; }, lean: async () => ({ name: merchant }) }; } },
  });
  assert.equal(lines[0].commissionSnapshot.commissionKsh, 30);
  assert.equal(lines[1].commissionSnapshot.commissionKsh, 10);
  assert.equal(lines[0].commissionSnapshot.merchantName, 'merchant-a');
  assert.equal(lines[1].commissionSnapshot.productName, 'B');
  assert.equal(Order.schema.path('products.commissionSnapshot.commissionRate').options.immutable, true);
  assert.equal(Order.schema.path('products.commissionSnapshot.unitPriceKsh').options.immutable, true);
});

test('proportional refund reversals preserve the final cumulative amount', () => {
  let refunded = 0;
  refunded += calculateProportionalReversal(7, refunded, 0, 3, 0, 1);
  refunded += calculateProportionalReversal(7, refunded, 0, 3, 1, 1);
  refunded += calculateProportionalReversal(7, refunded, 0, 3, 2, 1);
  assert.equal(refunded, 7);
});
