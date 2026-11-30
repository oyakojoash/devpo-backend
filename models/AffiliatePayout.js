const mongoose = require('mongoose');

const payoutAllocationSchema = new mongoose.Schema({
  earning: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateEarning', required: true },
  amountKsh: { type: Number, required: true, min: 1 },
}, { _id: false });

const affiliatePayoutSchema = new mongoose.Schema({
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true, immutable: true },
  amountKsh: { type: Number, required: true, min: 1, immutable: true },
  idempotencyKey: { type: String, required: true, immutable: true },
  allocations: { type: [payoutAllocationSchema], required: true, immutable: true },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'paid'], default: 'pending', required: true },
  paymentReference: { type: String, default: null },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  reviewedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  history: [{ status: { type: String, required: true }, actor: { type: mongoose.Schema.Types.ObjectId, default: null }, occurredAt: { type: Date, required: true }, note: { type: String, default: '' } }],
}, { timestamps: true, strict: 'throw', autoIndex: false, autoCreate: false });

affiliatePayoutSchema.index({ affiliate: 1, createdAt: -1 }, { name: 'affiliate_payout_history' });
affiliatePayoutSchema.index({ affiliate: 1, status: 1 }, { name: 'affiliate_payout_status' });
affiliatePayoutSchema.index({ affiliate: 1, idempotencyKey: 1 }, { unique: true, name: 'uniq_affiliate_payout_idempotency' });
affiliatePayoutSchema.index({ paymentReference: 1 }, { unique: true, name: 'uniq_affiliate_payout_payment_reference', partialFilterExpression: { paymentReference: { $type: 'string' } } });

module.exports = mongoose.models.AffiliatePayout || mongoose.model('AffiliatePayout', affiliatePayoutSchema);
