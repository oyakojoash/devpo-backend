const express = require('express');
const asyncHandler = require('express-async-handler');
const AffiliateEarning = require('../models/AffiliateEarning');
const AffiliatePayout = require('../models/AffiliatePayout');
const AffiliateFinancialAccount = require('../models/AffiliateFinancialAccount');
const { protectAffiliate } = require('../middleware/protectAffiliate');
const { requestPayout } = require('../services/affiliatePayoutService');
const { parseDateRange } = require('../services/financialReportingService');

function createAffiliateFinancialsRouter({ protect = protectAffiliate, EarningModel = AffiliateEarning, PayoutModel = AffiliatePayout,
  AccountModel = AffiliateFinancialAccount, payoutRequest = requestPayout } = {}) {
  const router = express.Router();
  router.get('/', protect, asyncHandler(async (req, res) => {
    const { start, end } = parseDateRange(req.query);
    const createdAt = start || end ? { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) } : null;
    const [earnings, payouts, account] = await Promise.all([
      EarningModel.find({ affiliate: req.affiliate._id, ...(createdAt ? { createdAt } : {}) }).sort({ createdAt: -1 }).lean(),
      PayoutModel.find({ affiliate: req.affiliate._id, ...(createdAt ? { createdAt } : {}) }).sort({ createdAt: -1 }).lean(),
      AccountModel.findOne({ affiliate: req.affiliate._id }).lean(),
    ]);
    const summary = earnings.reduce((result, earning) => {
      result.pendingKsh += earning.status === 'pending' ? earning.payableAmountKsh : 0;
      result.availableKsh += earning.availableAmountKsh || 0;
      result.payoutPendingKsh += earning.reservedAmountKsh || 0;
      result.paidKsh += earning.paidAmountKsh || 0;
      result.refundedKsh += earning.refundAmountKsh || 0;
      result.recoveredKsh += earning.recoveryAppliedKsh || 0;
      return result;
    }, { pendingKsh: 0, availableKsh: 0, payoutPendingKsh: 0, paidKsh: 0, refundedKsh: 0, recoveredKsh: 0 });
    summary.recoveryBalanceKsh = account?.recoveryBalanceKsh || 0;
    return res.json({ summary, earnings, payouts });
  }));
  router.post('/payouts', protect, asyncHandler(async (req, res) => {
    if (!req.body || Object.keys(req.body).some((key) => key !== 'amountKsh') || !Number.isSafeInteger(req.body.amountKsh)) {
      return res.status(400).json({ message: 'Provide a whole-KSh amountKsh' });
    }
    const payout = await payoutRequest(req.affiliate._id, req.body.amountKsh,
      req.get?.('Idempotency-Key') || req.headers?.['idempotency-key']);
    return res.status(202).json({ payout });
  }));
  return router;
}

module.exports = { createAffiliateFinancialsRouter };
