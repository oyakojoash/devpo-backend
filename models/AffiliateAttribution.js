const mongoose = require('mongoose');

const attributionHistorySchema = new mongoose.Schema({
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true },
  referral: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateReferral', required: true },
  merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant', required: true },
  recordedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { _id: false });

const affiliateAttributionSchema = new mongoose.Schema({
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'MerchantProduct', required: true, immutable: true },
  merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant', required: true },
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true },
  referral: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateReferral', required: true },
  recordedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  history: { type: [attributionHistorySchema], default: [] },
}, { timestamps: true, strict: 'throw', autoIndex: false, autoCreate: false });

affiliateAttributionSchema.index({ customer: 1, product: 1 }, { unique: true, name: 'uniq_customer_product_affiliate_attribution' });
affiliateAttributionSchema.index({ customer: 1, expiresAt: 1 }, { name: 'customer_affiliate_attribution_expiry' });

module.exports = mongoose.models.AffiliateAttribution || mongoose.model('AffiliateAttribution', affiliateAttributionSchema);
