const mongoose = require('mongoose');

const affiliateReferralClickSchema = new mongoose.Schema({
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true, immutable: true },
  referral: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateReferral', required: true, immutable: true },
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'MerchantProduct', required: true, immutable: true },
  occurredAt: { type: Date, required: true, immutable: true },
  dedupeTokenHash: { type: String, required: true, immutable: true, select: false },
  expiresAt: { type: Date, required: true, immutable: true },
}, { timestamps: true, strict: 'throw', autoIndex: false, autoCreate: false });

affiliateReferralClickSchema.index({ referral: 1, occurredAt: -1 }, { name: 'affiliate_referral_click_time' });
affiliateReferralClickSchema.index({ affiliate: 1, occurredAt: -1 }, { name: 'affiliate_click_time' });
affiliateReferralClickSchema.index({ referral: 1, dedupeTokenHash: 1 }, { unique: true, name: 'uniq_referral_click_dedupe_token' });
affiliateReferralClickSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'affiliate_click_ttl' });

module.exports = mongoose.models.AffiliateReferralClick || mongoose.model('AffiliateReferralClick', affiliateReferralClickSchema);
