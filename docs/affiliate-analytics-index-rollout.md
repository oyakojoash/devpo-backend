# Affiliate analytics tracking indexes

The two tracking models set `autoIndex: false` and `autoCreate: false`. The application performs read-only index readiness checks at startup and refuses to serve traffic until all indexes below are present. No application startup path creates these indexes.

Before deploying code that writes these collections, provision the collections and indexes through the reviewed database change process. Use the `AffiliateReferralClick` collection for click indexes and `AffiliateAttributionEvent` for attribution event indexes:

```javascript
db.affiliatereferralclicks.createIndex(
  { referral: 1, occurredAt: -1 },
  { name: 'affiliate_referral_click_time' }
)
db.affiliatereferralclicks.createIndex(
  { affiliate: 1, occurredAt: -1 },
  { name: 'affiliate_click_time' }
)
db.affiliatereferralclicks.createIndex(
  { referral: 1, dedupeTokenHash: 1 },
  { name: 'uniq_referral_click_dedupe_token', unique: true }
)
db.affiliatereferralclicks.createIndex(
  { expiresAt: 1 },
  { name: 'affiliate_click_ttl', expireAfterSeconds: 0 }
)
db.affiliateattributionevents.createIndex(
  { affiliate: 1, occurredAt: -1 },
  { name: 'affiliate_attribution_event_time' }
)
db.affiliateattributionevents.createIndex(
  { customer: 1, product: 1, occurredAt: -1 },
  { name: 'customer_product_attribution_event_time' }
)
```

Confirm the actual collection names with the deployed Mongoose model configuration before applying. Review unique-index conflicts and TTL behavior in staging first. The click TTL is 48 hours. MongoDB TTL deletion is asynchronous, so expired click documents may remain briefly beyond 48 hours. Attribution events are append-only and have no TTL.

The browser reuses its random session token for up to 30 minutes, then rotates it. The unique referral/token-hash index makes retries during that token lifetime idempotent. This is a client-session dedupe window; clearing session storage or using a separate browser tab can result in another count.

## Migration commands

The dedicated migration loads the backend `.env` convention, prints only the MongoDB host and database name, and defaults to a connected, read-only dry run. Run these commands from the backend repository root. Dry-run connects to the configured target and inspects it without creating collections or indexes:

```powershell
node scripts/migrateAffiliateAnalyticsIndexes.js --dry-run
```

After reviewing the dry-run output and authorizing the production change, run this in a PowerShell session configured with the production `MONGO_URI`. The script additionally requires `NODE_ENV=production`, the repository's configured production host, and a database matching the explicit expected database:

```powershell
$env:NODE_ENV = 'production'
node scripts/migrateAffiliateAnalyticsIndexes.js --execute --confirm-production --expect-database=dvepo
```

Execution creates only absent collections and indexes. Existing indexes with incompatible keys or options cause it to abort before writes; unique-index duplicates also abort before writes. Re-running after successful provisioning verifies the same definitions and creates nothing further.
