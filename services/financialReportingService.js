const Order = require('../models/Order');
const OrderRefund = require('../models/OrderRefund');
const AffiliateEarning = require('../models/AffiliateEarning');
const AffiliatePayout = require('../models/AffiliatePayout');

function parseDateRange(query = {}) {
  if (Object.keys(query).some((key) => !['from', 'to'].includes(key))) {
    throw Object.assign(new Error('Only from and to date filters are supported'), { status: 400 });
  }
  const { from, to } = query;
  if ((from !== undefined && typeof from !== 'string') || (to !== undefined && typeof to !== 'string')) {
    throw Object.assign(new Error('Reporting dates must be ISO date strings'), { status: 400 });
  }
  const start = from === undefined ? null : new Date(from);
  const end = to === undefined ? null : new Date(to);
  if ((start && Number.isNaN(start.getTime())) || (end && Number.isNaN(end.getTime())) || (start && end && start > end)) {
    throw Object.assign(new Error('Invalid reporting date range'), { status: 400 });
  }
  return { start, end };
}

async function merchantFinancialSummary(merchantId, query = {}, {
  OrderModel = Order, RefundModel = OrderRefund, EarningModel = AffiliateEarning,
} = {}) {
  const { start, end } = parseDateRange(query);
  const filter = { 'merchantGroups.merchant': merchantId };
  if (start || end) filter.createdAt = { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) };
  const orders = await OrderModel.find(filter).sort({ createdAt: -1 }).lean();
  const result = {
    period: { from: start?.toISOString() || null, to: end?.toISOString() || null },
    grossProductSalesKsh: 0, affiliateAttributedSalesKsh: 0, directSalesKsh: 0,
    merchantCommissionKsh: 0, affiliateCommissionKsh: 0, dvepoCommissionKsh: 0,
    refundsKsh: 0, commissionReversalsKsh: 0, netMerchantEarningsKsh: 0,
    pendingEarningsKsh: 0, availableEarningsKsh: null, paidAmountsKsh: null,
    affiliateEarnings: { pendingKsh: 0, availableKsh: 0, payoutPendingKsh: 0, paidKsh: 0 },
    orderCount: orders.length,
  };
  for (const order of orders) {
    const group = order.merchantGroups?.find((item) => String(item.merchant) === String(merchantId));
    if (!group) continue;
    const paid = Boolean(group.paymentReceivedAt);
    for (const index of group.productIndexes || []) {
      const line = order.products?.[index];
      if (!line) continue;
      const amount = Number(line.price || 0) * Number(line.quantity || 0);
      const refunded = Number(line.refundedAmountKsh || 0);
      const snapshot = line.commissionSnapshot;
      result.grossProductSalesKsh += amount;
      result.refundsKsh += refunded;
      if (snapshot) {
        result.affiliateAttributedSalesKsh += amount;
        result.merchantCommissionKsh += snapshot.commissionKsh || 0;
        result.affiliateCommissionKsh += snapshot.affiliateKsh || 0;
        result.dvepoCommissionKsh += snapshot.dvepoKsh || 0;
        result.commissionReversalsKsh += line.refundedCommissionKsh || 0;
        result.netMerchantEarningsKsh += paid ? amount - (snapshot.commissionKsh || 0) + (line.refundedCommissionKsh || 0) - refunded : 0;
      } else {
        result.directSalesKsh += amount;
        result.netMerchantEarningsKsh += paid ? amount - refunded : 0;
      }
      if (!paid) result.pendingEarningsKsh += Math.max(0, amount - (snapshot?.commissionKsh || 0) - refunded);
    }
  }
  const earningFilter = { merchant: merchantId };
  if (start || end) {
    const createdAt = { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) };
    earningFilter.createdAt = createdAt;
  }
  const earnings = await EarningModel.find(earningFilter).lean();
  const refundFilter = { merchant: merchantId };
  if (start || end) refundFilter.createdAt = { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) };
  const refunds = await RefundModel.find(refundFilter).sort({ createdAt: -1 }).lean();
  result.refunds = refunds;
  result.refundCount = refunds.length;
  result.affiliateEarnings.availableKsh = earnings.reduce((sum, item) => sum + (item.availableAmountKsh || 0), 0);
  result.affiliateEarnings.payoutPendingKsh = earnings.reduce((sum, item) => sum + (item.reservedAmountKsh || 0), 0);
  result.affiliateEarnings.paidKsh = earnings.reduce((sum, item) => sum + (item.paidAmountKsh || 0), 0);
  result.affiliateEarnings.pendingKsh = earnings.filter((item) => item.status === 'pending').reduce((sum, item) => sum + item.payableAmountKsh, 0);
  result.merchantPayoutReportingAvailable = false;
  result.pendingMerchantPayoutsKsh = null;
  result.completedMerchantPayoutsKsh = null;
  return result;
}

async function dvepoCommissionSummary(query = {}, {
  OrderModel = Order, RefundModel = OrderRefund, EarningModel = AffiliateEarning, PayoutModel = AffiliatePayout,
} = {}) {
  const { start, end } = parseDateRange(query);
  const filter = { 'products.commissionSnapshot': { $exists: true } };
  if (start || end) filter.createdAt = { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) };
  const orders = await OrderModel.find(filter).sort({ createdAt: -1 }).lean();
  const result = {
    period: { from: start?.toISOString() || null, to: end?.toISOString() || null },
    eligibleAffiliateSalesKsh: 0, confirmedEligibleAffiliateSalesKsh: 0,
    merchantCommissionKsh: 0, confirmedMerchantCommissionKsh: 0,
    affiliateCommissionKsh: 0, confirmedAffiliateCommissionKsh: 0,
    dvepoRetainedCommissionKsh: 0, refundsKsh: 0, commissionReversalsKsh: 0,
    netCommissionRevenueKsh: 0, byMerchant: {}, bySubscriptionPlan: {},
    pendingAffiliateLiabilityKsh: 0, availableAffiliateLiabilityKsh: 0, payoutPendingKsh: 0, paidAffiliateKsh: 0,
  };
  for (const order of orders) for (const line of order.products || []) {
    const snapshot = line.commissionSnapshot;
    if (!snapshot) continue;
    const sales = Number(snapshot.commissionableAmountKsh || 0);
    const group = order.merchantGroups?.find((item) => String(item.merchant) === String(snapshot.merchant));
    const confirmed = Boolean(group?.paymentReceivedAt);
    result.eligibleAffiliateSalesKsh += sales;
    if (confirmed) result.confirmedEligibleAffiliateSalesKsh = (result.confirmedEligibleAffiliateSalesKsh || 0) + sales;
    result.merchantCommissionKsh += snapshot.commissionKsh || 0;
    if (confirmed) result.confirmedMerchantCommissionKsh += snapshot.commissionKsh || 0;
    result.affiliateCommissionKsh += snapshot.affiliateKsh || 0;
    if (confirmed) result.confirmedAffiliateCommissionKsh += snapshot.affiliateKsh || 0;
    result.dvepoRetainedCommissionKsh += snapshot.dvepoKsh || 0;
    if (confirmed) result.confirmedDvepoCommissionKsh = (result.confirmedDvepoCommissionKsh || 0) + (snapshot.dvepoKsh || 0);
    result.refundsKsh += line.refundedAmountKsh || 0;
    result.commissionReversalsKsh += line.refundedCommissionKsh || 0;
    const merchantId = String(snapshot.merchant);
    const merchantRow = result.byMerchant[merchantId] || { merchantId, merchantName: snapshot.merchantName, salesKsh: 0, commissionKsh: 0, affiliateKsh: 0, dvepoKsh: 0 };
    merchantRow.salesKsh += sales;
    merchantRow.commissionKsh += snapshot.commissionKsh || 0;
    merchantRow.affiliateKsh += snapshot.affiliateKsh || 0;
    merchantRow.dvepoKsh += snapshot.dvepoKsh || 0;
    result.byMerchant[merchantId] = merchantRow;
    const plan = snapshot.subscriptionPlan;
    const planRow = result.bySubscriptionPlan[plan] || { plan, salesKsh: 0, commissionKsh: 0 };
    planRow.salesKsh += sales;
    planRow.commissionKsh += snapshot.commissionKsh || 0;
    result.bySubscriptionPlan[plan] = planRow;
  }
  result.netCommissionRevenueKsh = (result.confirmedDvepoCommissionKsh || 0) -
    orders.reduce((sum, order) => sum + (order.products || []).reduce((lineSum, line) => lineSum + (line.refundedDvepoKsh || 0), 0), 0);
  const earningFilter = {};
  if (start || end) earningFilter.createdAt = { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) };
  const refundFilter = start || end ? { createdAt: earningFilter.createdAt } : {};
  const [earnings, payouts, refunds] = await Promise.all([
    EarningModel.find(earningFilter).lean(),
    PayoutModel.find(start || end ? { createdAt: earningFilter.createdAt } : {}).lean(),
    RefundModel.find(refundFilter).sort({ createdAt: -1 }).lean(),
  ]);
  result.refunds = refunds;
  result.refundCount = refunds.length;
  result.pendingAffiliateLiabilityKsh = earnings.filter((item) => item.status === 'pending').reduce((sum, item) => sum + item.payableAmountKsh, 0);
  result.availableAffiliateLiabilityKsh = earnings.reduce((sum, item) => sum + (item.availableAmountKsh || 0), 0);
  result.payoutPendingKsh = payouts.filter((item) => ['pending', 'approved'].includes(item.status)).reduce((sum, item) => sum + item.amountKsh, 0);
  result.paidAffiliateKsh = earnings.reduce((sum, item) => sum + (item.paidAmountKsh || 0), 0);
  return result;
}

module.exports = { parseDateRange, merchantFinancialSummary, dvepoCommissionSummary };
