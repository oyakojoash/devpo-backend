const mongoose = require('mongoose');
const AffiliateAttribution = require('../models/AffiliateAttribution');
const AffiliateReferral = require('../models/AffiliateReferral');
const AffiliatePromotion = require('../models/AffiliatePromotion');
const MerchantProduct = require('../models/MerchantProduct');
const Affiliate = require('../models/Affiliate');
const AffiliateAttributionEvent = require('../models/AffiliateAttributionEvent');

const ATTRIBUTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

async function recordReferralAttribution(customerId, referralCode, {
  AttributionModel = AffiliateAttribution,
  ReferralModel = AffiliateReferral,
  PromotionModel = AffiliatePromotion,
  ProductModel = MerchantProduct,
  AffiliateModel = Affiliate,
  AttributionEventModel = AffiliateAttributionEvent,
  now = new Date(),
} = {}) {
  if (!mongoose.isObjectIdOrHexString(customerId) || typeof referralCode !== 'string' || !/^P-[A-Za-z0-9_-]{16}$/.test(referralCode)) {
    throw Object.assign(new Error('Invalid referral code'), { status: 400 });
  }
  const referral = await ReferralModel.findOne({ referralCode, status: 'active' }).lean();
  if (!referral) throw Object.assign(new Error('Referral code is invalid or inactive'), { status: 404 });
  const [promotion, product, affiliate] = await Promise.all([
    PromotionModel.findById(referral.affiliatePromotion).lean(),
    ProductModel.findById(referral.product).lean(),
    AffiliateModel.findById(referral.affiliate).select('_id status').lean(),
  ]);
  if (!promotion || promotion.status !== 'active' || String(promotion.affiliate) !== String(referral.affiliate) ||
    String(promotion.product) !== String(referral.product) || !product || String(referral.affiliate) === String(customerId) ||
    String(product._id) !== String(referral.product) || product.model !== 'retail' || product.status !== 'active' ||
    product.archivedAt || product.affiliatePromotionEnabled !== true || affiliate?.status !== 'active') {
    throw Object.assign(new Error('Referral is not eligible for this product'), { status: 409 });
  }
  const expiresAt = new Date(now.getTime() + ATTRIBUTION_WINDOW_MS);
  const previous = await AttributionModel.findOne({ customer: customerId, product: product._id }).lean();
  const update = {
    $set: { merchant: product.merchant, affiliate: referral.affiliate, referral: referral._id, recordedAt: now, expiresAt },
    $setOnInsert: { customer: customerId, product: product._id },
    $push: { history: { $each: [{ affiliate: referral.affiliate, referral: referral._id, merchant: product.merchant, recordedAt: now, expiresAt }], $slice: -20 } },
  };
  try {
    const attribution = await AttributionModel.findOneAndUpdate(
      { customer: customerId, product: product._id }, update,
      { upsert: true, new: true, runValidators: true },
    ).lean();
    await AttributionEventModel.create({ affiliate: referral.affiliate, referral: referral._id,
      promotion: promotion._id, product: product._id, customer: customerId,
      action: previous && String(previous.referral) !== String(referral._id) ? 'replaced' : 'attributed', occurredAt: now });
    return attribution;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const attribution = await AttributionModel.findOneAndUpdate({ customer: customerId, product: product._id }, update, { new: true, runValidators: true }).lean();
    await AttributionEventModel.create({ affiliate: referral.affiliate, referral: referral._id,
      promotion: promotion._id, product: product._id, customer: customerId,
      action: previous && String(previous.referral) !== String(referral._id) ? 'replaced' : 'attributed', occurredAt: now });
    return attribution;
  }
}

async function getValidAttribution(customerId, productId, { AttributionModel = AffiliateAttribution, ReferralModel = AffiliateReferral,
  PromotionModel = AffiliatePromotion, ProductModel = MerchantProduct, AffiliateModel = Affiliate, now = new Date() } = {}) {
  const attribution = await AttributionModel.findOne({ customer: customerId, product: productId, expiresAt: { $gt: now } }).lean();
  if (!attribution || String(attribution.affiliate) === String(customerId)) return null;
  const [referral, product, affiliate] = await Promise.all([
    ReferralModel.findOne({ _id: attribution.referral, status: 'active' }).lean(),
    ProductModel.findById(productId).lean(),
    AffiliateModel.findById(attribution.affiliate).select('_id status').lean(),
  ]);
  const validPromotion = referral ? await PromotionModel.findById(referral.affiliatePromotion).lean() : null;
  if (!referral || String(referral.affiliate) !== String(attribution.affiliate) || String(referral.product) !== String(productId) ||
    !validPromotion || validPromotion.status !== 'active' || String(validPromotion._id) !== String(referral.affiliatePromotion) ||
    String(validPromotion.affiliate) !== String(attribution.affiliate) ||
    String(validPromotion.product) !== String(productId) || !product || product.model !== 'retail' || product.status !== 'active' ||
    product.archivedAt || product.affiliatePromotionEnabled !== true || affiliate?.status !== 'active' ||
    String(product.merchant) !== String(attribution.merchant)) return null;
  return attribution;
}

module.exports = { ATTRIBUTION_WINDOW_MS, recordReferralAttribution, getValidAttribution };
