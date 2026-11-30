const mongoose = require('mongoose');

const affiliateFinancialAccountSchema = new mongoose.Schema({
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true, immutable: true },
  recoveryBalanceKsh: { type: Number, default: 0, min: 0 },
  history: [{ type: { type: String, enum: ['refund_recovery', 'earning_offset'], required: true }, amountKsh: { type: Number, required: true }, order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null }, occurredAt: { type: Date, required: true } }],
}, { timestamps: true, strict: 'throw', autoIndex: false, autoCreate: false });

affiliateFinancialAccountSchema.index({ affiliate: 1 }, { unique: true, name: 'uniq_affiliate_financial_account' });

module.exports = mongoose.models.AffiliateFinancialAccount || mongoose.model('AffiliateFinancialAccount', affiliateFinancialAccountSchema);
