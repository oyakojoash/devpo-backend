const express = require('express');
const asyncHandler = require('express-async-handler');
const { protect } = require('../middleware/auth');
const { recordReferralAttribution } = require('../services/affiliateAttributionService');

function createAffiliateAttributionRouter({ protectCustomer = protect, recordAttribution = recordReferralAttribution } = {}) {
  const router = express.Router();
  router.post('/', protectCustomer, asyncHandler(async (req, res) => {
    if (!req.body || Array.isArray(req.body) || Object.keys(req.body).some((key) => !['referralCode'].includes(key)) ||
      typeof req.body.referralCode !== 'string') {
      return res.status(400).json({ message: 'Provide a referralCode' });
    }
    try {
      const attribution = await recordAttribution(req.user._id, req.body.referralCode);
      return res.status(201).json({ attribution: {
        productId: String(attribution.product), merchantId: String(attribution.merchant),
        referralId: String(attribution.referral), recordedAt: attribution.recordedAt, expiresAt: attribution.expiresAt,
      } });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      throw error;
    }
  }));
  return router;
}

module.exports = { createAffiliateAttributionRouter };
