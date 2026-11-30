const { inspectCollectionIndexes } = require('./readOnlyIndexInspection');
const { hasEquivalentIndexDefinition } = require('./referralIndexDefinition');

const REQUIRED_INDEXES = {
  AffiliateAttribution: [
    { name: 'uniq_customer_product_affiliate_attribution', key: { customer: 1, product: 1 }, unique: true },
    { name: 'customer_affiliate_attribution_expiry', key: { customer: 1, expiresAt: 1 } },
  ],
  AffiliateEarning: [
    { name: 'uniq_affiliate_earning_order_line', key: { order: 1, orderLineId: 1 }, unique: true },
    { name: 'affiliate_earnings_status', key: { affiliate: 1, status: 1, createdAt: -1 } },
  ],
  AffiliatePayout: [
    { name: 'affiliate_payout_history', key: { affiliate: 1, createdAt: -1 } },
    { name: 'affiliate_payout_status', key: { affiliate: 1, status: 1 } },
    { name: 'uniq_affiliate_payout_idempotency', key: { affiliate: 1, idempotencyKey: 1 }, unique: true },
    { name: 'uniq_affiliate_payout_payment_reference', key: { paymentReference: 1 }, unique: true, partialFilterExpression: { paymentReference: { $type: 'string' } } },
  ],
  AffiliateFinancialAccount: [
    { name: 'uniq_affiliate_financial_account', key: { affiliate: 1 }, unique: true },
  ],
  OrderRefund: [
    { name: 'uniq_order_refund_idempotency', key: { order: 1, idempotencyKey: 1 }, unique: true },
    { name: 'merchant_refund_history', key: { merchant: 1, createdAt: -1 } },
  ],
};

async function ensureFinancialIndexes(models) {
  for (const [modelName, required] of Object.entries(REQUIRED_INDEXES)) {
    const Model = models[modelName];
    if (!Model) throw new Error(`Financial index model ${modelName} is missing`);
    const indexes = await inspectCollectionIndexes(Model);
    for (const spec of required) {
      if (!indexes.some((index) => hasEquivalentIndexDefinition(index, spec))) {
        const error = new Error(`Required financial index ${spec.name} for ${modelName} is missing or incompatible`);
        error.code = 'FINANCIAL_INDEX_NOT_READY';
        throw error;
      }
    }
  }
}

module.exports = { REQUIRED_INDEXES, ensureFinancialIndexes };
