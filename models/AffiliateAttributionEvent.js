const mongoose = require('mongoose');

const affiliateAttributionEventSchema = new mongoose.Schema({
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true, immutable: true },
  referral: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateReferral', required: true, immutable: true },
  promotion: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliatePromotion', required: true, immutable: true },
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'MerchantProduct', required: true, immutable: true },
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  action: { type: String, enum: ['attributed', 'replaced'], required: true, immutable: true },
  occurredAt: { type: Date, required: true, immutable: true },
}, { timestamps: true, strict: 'throw', autoIndex: false, autoCreate: false });

affiliateAttributionEventSchema.index({ affiliate: 1, occurredAt: -1 }, { name: 'affiliate_attribution_event_time' });
affiliateAttributionEventSchema.index({ customer: 1, product: 1, occurredAt: -1 }, { name: 'customer_product_attribution_event_time' });

module.exports = mongoose.models.AffiliateAttributionEvent || mongoose.model('AffiliateAttributionEvent', affiliateAttributionEventSchema);
