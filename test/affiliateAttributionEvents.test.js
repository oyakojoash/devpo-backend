const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { recordReferralAttribution } = require('../services/affiliateAttributionService');

const id = () => new mongoose.Types.ObjectId();
const affiliateA = id();
const affiliateB = id();
const customer = id();
const product = { _id: id(), merchant: id(), model: 'retail', status: 'active', archivedAt: null, affiliatePromotionEnabled: true };
const referrals = [
  { _id: id(), referralCode: 'P-abcdefghijklmnop', affiliate: affiliateA, affiliatePromotion: id(), product: product._id, status: 'active' },
  { _id: id(), referralCode: 'P-bcdefghijklmnopq', affiliate: affiliateB, affiliatePromotion: id(), product: product._id, status: 'active' },
];
const promotions = referrals.map((referral) => ({ _id: referral.affiliatePromotion, affiliate: referral.affiliate, product: product._id, status: 'active' }));
const events = [];
let current = null;
const query = (value) => ({ lean: async () => value });

test('successful repeated attribution events are appended and a newer affiliate is marked as replacement', async () => {
  const AttributionModel = {
    findOne: () => query(current),
    findOneAndUpdate(filter, update) {
      const next = { ...(current || {}), customer, product: product._id, ...update.$set };
      return { lean: async () => { current = next; return next; } };
    },
  };
  const deps = {
    AttributionModel,
    ReferralModel: { findOne: (filter) => query(referrals.find((row) => row.referralCode === filter.referralCode) || null) },
    PromotionModel: { findById: (promotionId) => query(promotions.find((row) => String(row._id) === String(promotionId)) || null) },
    ProductModel: { findById: () => query(product) },
    AffiliateModel: { findById(affiliateId) { return { select() { return this; }, lean: async () => ({ _id: affiliateId, status: 'active' }) }; } },
    AttributionEventModel: { async create(event) { events.push(event); return event; } },
  };
  await recordReferralAttribution(customer, referrals[0].referralCode, deps);
  await recordReferralAttribution(customer, referrals[0].referralCode, deps);
  await recordReferralAttribution(customer, referrals[1].referralCode, deps);
  assert.deepEqual(events.map((event) => event.action), ['attributed', 'attributed', 'replaced']);
  assert.equal(String(events[2].affiliate), String(affiliateB));
  assert.equal(events[2].email, undefined);
  await assert.rejects(recordReferralAttribution(customer, 'invalid', deps));
  assert.equal(events.length, 3);
});
