const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
process.env.JWT_SECRET ||= 'test-secret-that-is-longer-than-thirty-two-characters';
const { isQualifiedClickRequest, recordQualifiedReferralClick, CLICK_DEDUPE_WINDOW_MS, hashDeduplicationToken } = require('../services/affiliateClickService');
const { createAffiliateReferralsRouter } = require('../routes/affiliateReferrals');

async function invokeLookup(router, code, headers = {}) {
  const route = router.stack.find((layer) => layer.route?.path === '/:code').route;
  const res = { statusCode: 200, body: undefined, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await route.stack[0].handle({ params: { code }, headers }, res, (error) => { if (error) throw error; });
  return res;
}

test('qualified click requests require a random token and reject obvious automation and previews', () => {
  const token = 'a'.repeat(48);
  assert.equal(isQualifiedClickRequest({ headers: { 'x-referral-visitor-token': token, 'user-agent': 'Mozilla/5.0' } }), true);
  assert.equal(isQualifiedClickRequest({ headers: { 'x-referral-visitor-token': token, 'user-agent': 'Googlebot' } }), false);
  assert.equal(isQualifiedClickRequest({ headers: { 'x-referral-visitor-token': token, purpose: 'prefetch' } }), false);
  assert.equal(isQualifiedClickRequest({ headers: {} }), false);
});

test('click persistence hashes tokens, deduplicates retries, and accepts a rotated token after 30 minutes', async () => {
  const rows = [];
  const ClickModel = { async create(row) {
    const duplicate = rows.some((item) => String(item.referral) === String(row.referral) && item.dedupeTokenHash === row.dedupeTokenHash);
    if (duplicate) throw Object.assign(new Error('duplicate'), { code: 11000 });
    rows.push(row);
    return row;
  } };
  const at = new Date('2026-06-01T10:01:00.000Z');
  const ids = { affiliate: new mongoose.Types.ObjectId(), referral: new mongoose.Types.ObjectId(), product: new mongoose.Types.ObjectId() };
  const token = 'b'.repeat(48);
  assert.equal(await recordQualifiedReferralClick({ ...ids, token, now: at, ClickModel }), true);
  assert.equal(await recordQualifiedReferralClick({ ...ids, token, now: new Date(at.getTime() + 5 * 60_000), ClickModel }), false);
  assert.equal(await recordQualifiedReferralClick({ ...ids, token: 'c'.repeat(48), now: new Date(at.getTime() + CLICK_DEDUPE_WINDOW_MS + 60_000), ClickModel }), true);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].dedupeTokenHash, token);
  assert.equal(rows[0].dedupeTokenHash, hashDeduplicationToken(token));
  assert.equal(rows[0].expiresAt.getTime() - rows[0].occurredAt.getTime(), 48 * 60 * 60_000);
  assert.equal(rows.some((row) => Object.hasOwn(row, 'ip') || Object.hasOwn(row, 'userAgent')), false);
});

test('lookup records qualified clicks only after all referral entities pass eligibility checks', async () => {
  const referral = { _id: 'ref-1', referralCode: 'P-abcdefghijklmnop', affiliate: 'aff-1', affiliatePromotion: 'promo-1', product: 'prod-1', status: 'active' };
  let clicks = 0;
  const deps = {
    AffiliateReferralModel: { findOne: () => ({ lean: async () => referral }) },
    AffiliatePromotionModel: { findOne: () => ({ lean: async () => ({ status: 'active' }) }) },
    AffiliateModel: { findOne: () => ({ lean: async () => ({ status: 'active' }) }) },
    MerchantProductModel: { findOne: () => ({ lean: async () => ({ status: 'active', model: 'retail', affiliatePromotionEnabled: true, retail: { stock: 2 } }) }) },
    clickRecorder: async () => { clicks += 1; },
  };
  const router = createAffiliateReferralsRouter(deps);
  const token = 'a'.repeat(48);
  const valid = await invokeLookup(router, referral.referralCode, { 'x-referral-visitor-token': token, 'user-agent': 'Mozilla/5.0' });
  assert.equal(valid.statusCode, 200);
  assert.equal(clicks, 1);
  await invokeLookup(router, referral.referralCode, {});
  await invokeLookup(router, referral.referralCode, { 'x-referral-visitor-token': token, 'user-agent': 'WhatsApp-Preview' });
  assert.equal(clicks, 1);

  const unavailable = createAffiliateReferralsRouter({ ...deps,
    AffiliatePromotionModel: { findOne: () => ({ lean: async () => null }) },
  });
  const result = await invokeLookup(unavailable, referral.referralCode, { 'x-referral-visitor-token': token, 'user-agent': 'Mozilla/5.0' });
  assert.equal(result.statusCode, 404);
  assert.equal(clicks, 1);
});
