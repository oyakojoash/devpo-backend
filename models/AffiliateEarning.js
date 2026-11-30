const mongoose = require('mongoose');

const affiliateEarningSchema = new mongoose.Schema({
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true, immutable: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  orderLineId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant', required: true, immutable: true },
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'MerchantProduct', required: true, immutable: true },
  referral: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateReferral', required: true, immutable: true },
  grossAmountKsh: { type: Number, required: true, min: 0, immutable: true },
  refundAmountKsh: { type: Number, default: 0, min: 0 },
  payableAmountKsh: { type: Number, required: true, min: 0 },
  availableAmountKsh: { type: Number, default: 0, min: 0 },
  reservedAmountKsh: { type: Number, default: 0, min: 0 },
  paidAmountKsh: { type: Number, default: 0, min: 0 },
  recoveryAppliedKsh: { type: Number, default: 0, min: 0 },
  recoveryAmountKsh: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['pending', 'available', 'payout_pending', 'paid', 'adjusted', 'void'], default: 'pending', required: true },
  history: [{ status: { type: String, required: true }, amountKsh: { type: Number, required: true }, occurredAt: { type: Date, required: true }, reference: { type: String, default: null } }],
  availableAt: { type: Date, default: null },
  paidAt: { type: Date, default: null },
}, { timestamps: true, strict: 'throw', autoIndex: false, autoCreate: false });

affiliateEarningSchema.index({ order: 1, orderLineId: 1 }, { unique: true, name: 'uniq_affiliate_earning_order_line' });
affiliateEarningSchema.index({ affiliate: 1, status: 1, createdAt: -1 }, { name: 'affiliate_earnings_status' });

module.exports = mongoose.models.AffiliateEarning || mongoose.model('AffiliateEarning', affiliateEarningSchema);
