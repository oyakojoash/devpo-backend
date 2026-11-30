
const mongoose = require('mongoose');

const commissionSnapshotSchema = new mongoose.Schema({
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  orderLine: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant', required: true, immutable: true },
  merchantName: { type: String, default: '', immutable: true },
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'MerchantProduct', required: true, immutable: true },
  productName: { type: String, required: true, immutable: true },
  affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', required: true, immutable: true },
  referral: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateReferral', required: true, immutable: true },
  subscriptionPlan: { type: String, enum: ['free', 'growth', 'premium'], required: true, immutable: true },
  subscriptionPlanName: { type: String, required: true, immutable: true },
  commissionRate: { type: Number, required: true, min: 0, max: 1, immutable: true },
  unitPriceKsh: { type: Number, required: true, min: 0, immutable: true },
  quantity: { type: Number, required: true, min: 1, immutable: true },
  commissionableAmountKsh: { type: Number, required: true, min: 0, immutable: true },
  commissionKsh: { type: Number, required: true, min: 0, immutable: true },
  affiliateKsh: { type: Number, required: true, min: 0, immutable: true },
  dvepoKsh: { type: Number, required: true, min: 0, immutable: true },
  currency: { type: String, required: true, immutable: true },
  calculatedAt: { type: Date, required: true, immutable: true },
}, { _id: false, strict: 'throw' });

const orderSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },

  userInfo: {
    name: { type: String, required: false },
    email: { type: String },
    phone: { type: String },
  },

  products: [
    {
      productId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Product',
        required: true,
      },
      name: { type: String, required: true },
      price: { type: Number, required: true },
      quantity: { type: Number, required: true },
      sourceType: {
        type: String,
        enum: ['product', 'merchantProduct'],
        default: 'product',
      },
      ownerType: {
        type: String,
        enum: ['vendor', 'merchant'],
        default: 'vendor',
      },
      ownerId: mongoose.Schema.Types.ObjectId,
      ownerStoreId: String,
      image: String,
      currency: { type: String, default: 'KES' },
      stockRestored: { type: Boolean, default: false },
      affiliateAttribution: {
        affiliate: { type: mongoose.Schema.Types.ObjectId, ref: 'Affiliate', immutable: true },
        referral: { type: mongoose.Schema.Types.ObjectId, ref: 'AffiliateReferral', immutable: true },
        attributedAt: { type: Date, immutable: true },
      },
      commissionSnapshot: { type: commissionSnapshotSchema, default: undefined, immutable: true },
      refundedQuantity: { type: Number, default: 0, min: 0 },
      refundedAmountKsh: { type: Number, default: 0, min: 0 },
      refundedCommissionKsh: { type: Number, default: 0, min: 0 },
      refundedAffiliateKsh: { type: Number, default: 0, min: 0 },
      refundedDvepoKsh: { type: Number, default: 0, min: 0 },
    },
  ],

  totalPrice: {
    type: Number,
    required: true,
  },

  status: {
    type: String,
    enum: [
      'pending',
      'accepted',
      'processing',
      'shipped',
      'dispatched',
      'delivered',
      'cancelled',
      'rejected',
    ],
    default: 'pending',
  },

  merchantGroups: [{
    merchant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Merchant',
      required: true,
    },
    productIndexes: [Number],
    status: {
      type: String,
      enum: [
        'pending',
        'accepted',
        'rejected',
        'processing',
        'dispatched',
        'delivered',
        'cancelled',
      ],
      default: 'pending',
    },
    rejectionReason: String,
    paymentInstruction: { type: String, maxlength: 2000 },
    paymentLink: { type: String, maxlength: 2048 },
    paymentSentAt: Date,
    paymentReceivedAt: Date,
    paymentConfirmedAt: Date,
  }],

  statusHistory: [{
    status: String,
    actorType: {
      type: String,
      enum: ['admin', 'merchant', 'customer', 'system'],
    },
    actorId: mongoose.Schema.Types.ObjectId,
    changedAt: { type: Date, default: Date.now },
  }],

  vendorGroups: [{
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vendor',
    },
    vendorId: String,
    productIndexes: [Number],
  }],

  idempotencyKey: { type: String, select: false },
  idempotencyFingerprint: { type: String, select: false },

  shippingAddress: {
    recipient: { type: String },
    phone: { type: String },
    county: { type: String },
    town: { type: String },
    area: { type: String },
    building: { type: String },
    instructions: { type: String },
  },
}, {
  timestamps: true,
  autoIndex: false,
  autoCreate: false,
});

orderSchema.index({ user: 1, createdAt: -1 });

orderSchema.index(
  { user: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      idempotencyKey: { $type: 'string' },
    },
  }
);

module.exports =
  mongoose.models.Order || mongoose.model('Order', orderSchema);
