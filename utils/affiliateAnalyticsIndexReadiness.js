const { inspectCollectionIndexes } = require('./readOnlyIndexInspection');
const { hasEquivalentIndexDefinition } = require('./referralIndexDefinition');

const REQUIRED_INDEXES = {
  AffiliateReferralClick: [
    { name: 'affiliate_referral_click_time', key: { referral: 1, occurredAt: -1 } },
    { name: 'affiliate_click_time', key: { affiliate: 1, occurredAt: -1 } },
    { name: 'uniq_referral_click_dedupe_token', key: { referral: 1, dedupeTokenHash: 1 }, unique: true },
    { name: 'affiliate_click_ttl', key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ],
  AffiliateAttributionEvent: [
    { name: 'affiliate_attribution_event_time', key: { affiliate: 1, occurredAt: -1 } },
    { name: 'customer_product_attribution_event_time', key: { customer: 1, product: 1, occurredAt: -1 } },
  ],
};

async function ensureAffiliateAnalyticsIndexes(models) {
  for (const [modelName, required] of Object.entries(REQUIRED_INDEXES)) {
    const Model = models[modelName];
    if (!Model) throw new Error(`Affiliate analytics index model ${modelName} is missing`);
    const indexes = await inspectCollectionIndexes(Model);
    for (const spec of required) if (!indexes.some((index) => hasEquivalentIndexDefinition(index, spec))) {
      const error = new Error(`Required affiliate analytics index ${spec.name} for ${modelName} is missing or incompatible`);
      error.code = 'AFFILIATE_ANALYTICS_INDEX_NOT_READY';
      throw error;
    }
  }
}

module.exports = { REQUIRED_INDEXES, ensureAffiliateAnalyticsIndexes };
