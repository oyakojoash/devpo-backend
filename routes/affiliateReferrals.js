const express = require('express');
const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Affiliate = require('../models/Affiliate');
const AffiliatePromotion = require('../models/AffiliatePromotion');
const AffiliateReferral = require('../models/AffiliateReferral');
const AffiliateRecruitmentReferral = require('../models/AffiliateRecruitmentReferral');
const MerchantProduct = require('../models/MerchantProduct');
const { protectAffiliate } = require('../middleware/protectAffiliate');
const { createProductReferral, createRecruitmentReferral } = require('../services/affiliateReferralService');
const { hasExpectedDuplicateKey } = require('../utils/mongoDuplicateKey');
const { isQualifiedClickRequest, recordQualifiedReferralClick } = require('../services/affiliateClickService');

const objectIdPattern = /^[0-9a-fA-F]{24}$/;

function validBodyObject(body) {
  return Boolean(body && typeof body === 'object' && !Array.isArray(body));
}

function serializeProductReferral(referral) {
  return {
    id: String(referral._id),
    referralCode: referral.referralCode,
    promotionId: String(referral.affiliatePromotion),
    productId: String(referral.product),
    status: referral.status,
  };
}

function serializeRecruitmentReferral(referral) {
  return {
    id: String(referral._id),
    referralCode: referral.referralCode,
    status: referral.status,
  };
}

function handleServiceError(error, res) {
  if (error?.code === 'INVALID_REFERRAL_REFERENCE') {
    return res.status(400).json({ message: 'Invalid referral request' });
  }
  if (['AFFILIATE_PROMOTION_NOT_FOUND', 'AFFILIATE_PROMOTION_OWNERSHIP_MISMATCH', 'AFFILIATE_PROMOTION_PRODUCT_MISMATCH'].includes(error?.code)) {
    return res.status(404).json({ message: 'Affiliate promotion not found' });
  }
  if (error?.code === 'AFFILIATE_PROMOTION_NOT_ELIGIBLE') {
    return res.status(409).json({ message: 'Affiliate promotion is not active' });
  }
  if (error?.code === 'REFERRER_NOT_FOUND') {
    return res.status(404).json({ message: 'Affiliate not found' });
  }
  if (error?.code === 'REFERRAL_CODE_RETRY_EXHAUSTED') {
    return res.status(503).json({ message: 'Unable to create referral at this time' });
  }
  return null;
}

function createAffiliateReferralsRouter({
  AffiliateModel = Affiliate,
  AffiliatePromotionModel = AffiliatePromotion,
  AffiliateReferralModel = AffiliateReferral,
  AffiliateRecruitmentReferralModel = AffiliateRecruitmentReferral,
  MerchantProductModel = MerchantProduct,
  protect = protectAffiliate,
  createProductReferralService = createProductReferral,
  createRecruitmentReferralService = createRecruitmentReferral,
  clickRecorder = recordQualifiedReferralClick,
  clickErrorLogger = console,
} = {}) {
  const router = express.Router();

  // Public lookup deliberately returns only the destination product ID.
  router.get('/:code', asyncHandler(async (req, res) => {
    const code = req.params.code;
    if (typeof code !== 'string' || !/^P-[A-Za-z0-9_-]{16}$/.test(code)) {
      return res.status(404).json({ message: 'Referral link is invalid or unavailable' });
    }
    const referral = await AffiliateReferralModel.findOne({ referralCode: code, status: 'active' }).lean();
    if (!referral) return res.status(404).json({ message: 'Referral link is invalid or unavailable' });
    const [promotion, affiliate, product] = await Promise.all([
      AffiliatePromotionModel.findOne({ _id: referral.affiliatePromotion, affiliate: referral.affiliate, product: referral.product, status: 'active' }).lean(),
      AffiliateModel.findOne({ _id: referral.affiliate, status: 'active' }).lean(),
      MerchantProductModel.findOne({ _id: referral.product, status: 'active', archivedAt: null, affiliatePromotionEnabled: true }).lean(),
    ]);
    if (!promotion || !affiliate || !product || (product.model === 'retail' && !(product.retail?.stock > 0))) {
      return res.status(404).json({ message: 'Referral link is invalid or unavailable' });
    }
    // The lookup endpoint also validates pending attribution; only qualified
    // browser redirect requests with a short-lived client token are counted.
    if (isQualifiedClickRequest(req) && product.model === 'retail' && product.affiliatePromotionEnabled === true) {
      try {
        await clickRecorder({ affiliate: referral.affiliate, referral: referral._id, product: referral.product,
          token: req.headers['x-referral-visitor-token'] });
      } catch (error) {
        // Tracking storage must not make an otherwise valid referral link unusable.
        clickErrorLogger.error?.('Affiliate referral click was not recorded', { code: error?.code || 'CLICK_TRACKING_FAILED' });
      }
    }
    // Merchant storefront products use the existing public `mp_` ID format.
    return res.json({ productId: `mp_${product._id}` });
  }));

  router.post('/', protect, asyncHandler(async (req, res) => {
    if (!validBodyObject(req.body) || Object.keys(req.body).length !== 1 ||
      typeof req.body.promotionId !== 'string' || !objectIdPattern.test(req.body.promotionId)) {
      return res.status(400).json({ message: 'A valid promotionId is required' });
    }
    if (!mongoose.isObjectIdOrHexString(req.affiliate?._id)) {
      return res.status(401).json({ message: 'Affiliate not authenticated' });
    }

    const promotionId = new mongoose.Types.ObjectId(req.body.promotionId);
    const promotion = await AffiliatePromotionModel.findById(promotionId).lean();
    if (!promotion) return res.status(404).json({ message: 'Affiliate promotion not found' });
    if (String(promotion.affiliate) !== String(req.affiliate._id)) {
      return res.status(404).json({ message: 'Affiliate promotion not found' });
    }
    if (promotion.status !== 'active') {
      return res.status(409).json({ message: 'Affiliate promotion is not active' });
    }

    // Referral retrieval depends only on the owned membership and saved referral,
    // not on whether product display data can currently be resolved.
    const existingReferral = await AffiliateReferralModel.findOne({ affiliatePromotion: promotionId }).lean();
    if (existingReferral) {
      if (String(existingReferral.affiliatePromotion) !== String(promotion._id) ||
        String(existingReferral.affiliate) !== String(req.affiliate._id) ||
        String(existingReferral.product) !== String(promotion.product)) {
        return res.status(409).json({ message: 'Referral already exists with inconsistent membership data' });
      }
      return res.status(200).json({ referral: serializeProductReferral(existingReferral) });
    }

    let referral;
    let created = true;
    try {
      referral = await createProductReferralService({
        affiliateId: req.affiliate._id,
        affiliatePromotionId: promotionId,
        productId: promotion.product,
      }, { AffiliatePromotionModel, AffiliateReferralModel });
    } catch (error) {
      if (hasExpectedDuplicateKey(error, {
        keyPattern: { affiliatePromotion: 1 },
        indexName: 'uniq_affiliate_referral_promotion',
      })) {
        // The unique promotion index resolves concurrent requests. Return that
        // winner to make retries idempotent without weakening the constraint.
        referral = await AffiliateReferralModel.findOne({ affiliatePromotion: promotionId }).lean();
        if (!referral || String(referral.affiliatePromotion) !== String(promotion._id) ||
          String(referral.affiliate) !== String(req.affiliate._id) || String(referral.product) !== String(promotion.product)) {
          return res.status(409).json({ message: 'Referral already exists' });
        }
        created = false;
      } else {
        const knownError = handleServiceError(error, res);
        if (knownError) return knownError;
        throw error;
      }
    }

    return res.status(created ? 201 : 200).json({ referral: serializeProductReferral(referral) });
  }));

  router.post('/recruitment', protect, asyncHandler(async (req, res) => {
    if (req.body !== undefined && (!validBodyObject(req.body) || Object.keys(req.body).length !== 0)) {
      return res.status(400).json({ message: 'Recruitment referral creation does not accept client-supplied identity fields' });
    }
    if (!mongoose.isObjectIdOrHexString(req.affiliate?._id)) {
      return res.status(401).json({ message: 'Affiliate not authenticated' });
    }

    let referral;
    let created = true;
    try {
      referral = await createRecruitmentReferralService({ referrerId: req.affiliate._id }, {
        AffiliateModel,
        AffiliateRecruitmentReferralModel,
      });
    } catch (error) {
      if (hasExpectedDuplicateKey(error, {
        keyPattern: { referrer: 1 },
        indexName: 'uniq_recruitment_referrer',
      })) {
        // The unique referrer index serializes concurrent requests.
        referral = await AffiliateRecruitmentReferralModel.findOne({ referrer: req.affiliate._id }).lean();
        if (!referral || String(referral.referrer) !== String(req.affiliate._id)) {
          return res.status(409).json({ message: 'Recruitment referral already exists' });
        }
        created = false;
      } else {
        const knownError = handleServiceError(error, res);
        if (knownError) return knownError;
        throw error;
      }
    }

    return res.status(created ? 201 : 200).json({ referral: serializeRecruitmentReferral(referral) });
  }));

  return router;
}

module.exports = { createAffiliateReferralsRouter, serializeProductReferral, serializeRecruitmentReferral };
