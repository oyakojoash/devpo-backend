const crypto = require('node:crypto');
const AffiliateReferralClick = require('../models/AffiliateReferralClick');

const CLICK_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
const CLICK_RETENTION_MS = 48 * 60 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const AUTOMATION_PATTERN = /bot|crawler|spider|preview|scanner|fetcher|curl|wget|headless|monitor/i;

function isQualifiedClickRequest(req) {
  const headers = req?.headers || {};
  const userAgent = headers['user-agent'] || '';
  const purpose = `${headers.purpose || ''} ${headers['sec-purpose'] || ''} ${headers['x-moz'] || ''}`;
  return typeof headers['x-referral-visitor-token'] === 'string' && TOKEN_PATTERN.test(headers['x-referral-visitor-token']) &&
    !AUTOMATION_PATTERN.test(userAgent) && !/prefetch|preview|prerender/i.test(purpose);
}

function hashDeduplicationToken(token, secret = process.env.JWT_SECRET) {
  if (!secret || secret.length < 32) throw new Error('A configured application secret is required for referral click deduplication');
  return crypto.createHmac('sha256', secret).update(token).digest('hex');
}

async function recordQualifiedReferralClick({ affiliate, referral, product, token, now = new Date(), ClickModel = AffiliateReferralClick }) {
  const expiresAt = new Date(now.getTime() + CLICK_RETENTION_MS);
  try {
    await ClickModel.create({ affiliate, referral, product, occurredAt: now,
      dedupeTokenHash: hashDeduplicationToken(token), expiresAt });
    return true;
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

module.exports = { CLICK_DEDUPE_WINDOW_MS, CLICK_RETENTION_MS, TOKEN_PATTERN, isQualifiedClickRequest, hashDeduplicationToken, recordQualifiedReferralClick };
