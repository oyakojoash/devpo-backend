const mongoose = require('mongoose');

const refundLineSchema = new mongoose.Schema({
  orderLineId: { type: mongoose.Schema.Types.ObjectId, required: true },
  quantity: { type: Number, required: true, min: 1 },
  amountKsh: { type: Number, required: true, min: 1 },
  commissionKsh: { type: Number, required: true, min: 0 },
  affiliateKsh: { type: Number, required: true, min: 0 },
  dvepoKsh: { type: Number, required: true, min: 0 },
}, { _id: false });

const orderRefundSchema = new mongoose.Schema({
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant', required: true, immutable: true },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, immutable: true },
  idempotencyKey: { type: String, required: true, immutable: true },
  fingerprint: { type: String, required: true, immutable: true },
  lines: { type: [refundLineSchema], required: true },
  totalAmountKsh: { type: Number, required: true, min: 1 },
  reason: { type: String, required: true, maxlength: 1000 },
  createdAt: { type: Date, required: true, default: Date.now, immutable: true },
}, { timestamps: true, strict: 'throw', autoIndex: false, autoCreate: false });

orderRefundSchema.index({ order: 1, idempotencyKey: 1 }, { unique: true, name: 'uniq_order_refund_idempotency' });
orderRefundSchema.index({ merchant: 1, createdAt: -1 }, { name: 'merchant_refund_history' });

module.exports = mongoose.models.OrderRefund || mongoose.model('OrderRefund', orderRefundSchema);
