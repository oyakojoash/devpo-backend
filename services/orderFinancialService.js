const Merchant = require('../models/Merchant');
const MerchantSubscription = require('../models/MerchantSubscription');
const AffiliateEarning = require('../models/AffiliateEarning');
const AffiliateFinancialAccount = require('../models/AffiliateFinancialAccount');
const subscriptionService = require('./merchantSubscriptionService');
const { getValidAttribution } = require('./affiliateAttributionService');
const { calculateMerchantCommission } = require('./commissionAccounting');

const PLAN_NAMES = { free: 'Free', growth: 'Growth', premium: 'Premium' };

async function applyCommissionSnapshots(lines, customerId, {
  now = new Date(), AttributionLookup = getValidAttribution, getEffective = subscriptionService.getEffectiveSubscription,
  SubscriptionModel = MerchantSubscription, MerchantModel = Merchant, orderId,
} = {}) {
  const eligible = [];
  for (const line of lines) {
    if (line.sourceType !== 'merchantProduct' || line.ownerType !== 'merchant') continue;
    const attribution = await AttributionLookup(customerId, line.productId, { now });
    if (attribution) eligible.push({ line, attribution });
  }
  const byMerchant = new Map();
  for (const item of eligible) byMerchant.set(String(item.line.ownerId), [...(byMerchant.get(String(item.line.ownerId)) || []), item]);
  for (const [merchantId, items] of byMerchant) {
    const subscription = await getEffective(merchantId, { SubscriptionModel, now: () => now });
    const merchant = await MerchantModel.findById(merchantId).select('name').lean();
    const amounts = calculateMerchantCommission(items.map(({ line }) => line), subscription.plan.commissionRate);
    items.forEach(({ line, attribution }, index) => {
      const amount = amounts[index];
      line.affiliateAttribution = { affiliate: attribution.affiliate, referral: attribution.referral, attributedAt: attribution.recordedAt };
      line.commissionSnapshot = {
        order: orderId,
        orderLine: line._id,
        merchant: line.ownerId,
        merchantName: merchant?.name || '',
        product: line.productId,
        productName: line.name,
        affiliate: attribution.affiliate,
        referral: attribution.referral,
        subscriptionPlan: subscription.plan.id,
        subscriptionPlanName: PLAN_NAMES[subscription.plan.id] || subscription.plan.id,
        commissionRate: subscription.plan.commissionRate,
        unitPriceKsh: line.price,
        quantity: line.quantity,
        commissionableAmountKsh: amount.basisKsh,
        commissionKsh: amount.commissionKsh,
        affiliateKsh: amount.affiliateKsh,
        dvepoKsh: amount.dvepoKsh,
        currency: line.currency || 'KES',
        calculatedAt: now,
      };
    });
  }
  return lines;
}

async function ensureAffiliateEarnings(order, { EarningModel = AffiliateEarning, session } = {}) {
  for (const line of order.products || []) {
    const snapshot = line.commissionSnapshot;
    if (!snapshot || snapshot.affiliateKsh <= 0) continue;
    const group = order.merchantGroups?.find((item) => String(item.merchant) === String(snapshot.merchant));
    if (['cancelled', 'rejected'].includes(group?.status)) continue;
    await EarningModel.updateOne(
      { order: order._id, orderLineId: line._id },
      { $setOnInsert: {
        affiliate: snapshot.affiliate,
        order: order._id,
        orderLineId: line._id,
        merchant: snapshot.merchant,
        product: snapshot.product,
        referral: snapshot.referral,
        grossAmountKsh: snapshot.affiliateKsh,
        payableAmountKsh: snapshot.affiliateKsh,
        availableAmountKsh: 0,
        status: 'pending',
        history: [{ status: 'pending', amountKsh: snapshot.affiliateKsh, occurredAt: snapshot.calculatedAt }],
      } },
      { upsert: true, ...(session ? { session } : {}) },
    );
  }
}

async function voidAffiliateEarnings(orderId, merchantId, { EarningModel = AffiliateEarning, now = new Date(), session } = {}) {
  const query = EarningModel.find({ order: orderId, merchant: merchantId, status: 'pending' });
  const earnings = session ? await query.session(session) : await query;
  for (const earning of earnings) {
    earning.status = 'void';
    earning.history.push({ status: 'void', amountKsh: earning.payableAmountKsh, occurredAt: now });
    await earning.save(session ? { session } : {});
  }
  return earnings.length;
}

async function makeEarningsAvailable(orderId, merchantId, { EarningModel = AffiliateEarning, AccountModel = AffiliateFinancialAccount, now = new Date(), session } = {}) {
  const query = EarningModel.find({ order: orderId, merchant: merchantId, status: 'pending' });
  const earnings = session ? await query.session(session) : await query;
  for (const earning of earnings) {
    const accountQuery = AccountModel.findOneAndUpdate(
      { affiliate: earning.affiliate },
      { $setOnInsert: { affiliate: earning.affiliate, recoveryBalanceKsh: 0, history: [] } },
      { upsert: true, new: true, ...(session ? { session } : {}) },
    );
    const account = await accountQuery;
    const offset = Math.min(earning.payableAmountKsh, account.recoveryBalanceKsh || 0);
    earning.recoveryAppliedKsh += offset;
    earning.availableAmountKsh = earning.payableAmountKsh - earning.recoveryAppliedKsh;
    earning.status = earning.availableAmountKsh > 0 ? 'available' : 'adjusted';
    earning.availableAt = now;
    earning.history.push({ status: earning.status, amountKsh: earning.availableAmountKsh, occurredAt: now });
    await earning.save(session ? { session } : {});
    if (offset > 0) {
      account.recoveryBalanceKsh -= offset;
      account.history.push({ type: 'earning_offset', amountKsh: offset, order: orderId, occurredAt: now });
      await account.save(session ? { session } : {});
    }
  }
  return earnings.length;
}

module.exports = { PLAN_NAMES, applyCommissionSnapshots, ensureAffiliateEarnings, makeEarningsAvailable, voidAffiliateEarnings };
