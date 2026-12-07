const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const Merchant = require('../models/Merchant');
const Vendor = require('../models/Vendor');
const { protectMerchant } = require('../middleware/protectMerchant');

const RESERVATION_LEASE_MS = 2 * 60 * 1000;
const storeProvisioningLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

const linkedVendor = async (VendorModel, merchantId) => {
  const rows = await VendorModel.find({ merchantId }).select('_id id name logo description approvalStatus status settings').lean();
  if (rows.length > 1) throw Object.assign(new Error('Multiple stores are associated with this merchant'), { code: 'MULTIPLE_LINKED_STORES' });
  return rows[0] || null;
};

async function ensureMerchantStore({
  MerchantModel = Merchant,
  VendorModel = Vendor,
  merchant,
  randomUUID = crypto.randomUUID,
  now = () => new Date(),
}) {
  const merchantId = merchant?._id;
  if (!merchantId) throw Object.assign(new Error('Merchant not authenticated'), { code: 'UNAUTHENTICATED' });

  const existing = await linkedVendor(VendorModel, merchantId);
  if (existing) return { vendor: existing, created: false };

  const lockToken = randomUUID();
  const currentTime = now();
  const reservation = await MerchantModel.findOneAndUpdate(
    {
      _id: merchantId,
      $or: [
        { vendorApplicationReservation: { $exists: false } },
        { 'vendorApplicationReservation.expiresAt': { $lte: currentTime } },
      ],
    },
    { $set: { vendorApplicationReservation: { token: lockToken, expiresAt: new Date(currentTime.getTime() + RESERVATION_LEASE_MS) } } },
    { new: true },
  ).select('_id');

  if (!reservation) {
    const recovered = await linkedVendor(VendorModel, merchantId);
    if (recovered) return { vendor: recovered, created: false };
    throw Object.assign(new Error('Store provisioning is already in progress'), { code: 'PROVISIONING_IN_PROGRESS' });
  }

  try {
    const recovered = await linkedVendor(VendorModel, merchantId);
    if (recovered) return { vendor: recovered, created: false };

    const details = typeof merchant.toObject === 'function' ? merchant.toObject() : merchant;
    const data = {
      id: `merchant-store-${merchantId}`,
      merchantId,
      name: details.name,
      logo: details.profileImage || '',
      description: `${details.name} storefront`,
      businessName: details.name,
      contactEmail: details.email,
      contactPhone: details.phone,
      approvalStatus: 'approved',
      status: 'active',
      settings: { store: { visible: true } },
    };
    try {
      const vendor = await VendorModel.create(data);
      return { vendor, created: true };
    } catch (error) {
      // A retry after an insert with a lost response, or another provisioner
      // winning an insert race, reuses the linked record.
      if (error?.code === 11000) {
        const raced = await linkedVendor(VendorModel, merchantId);
        if (raced) return { vendor: raced, created: false };
      }
      throw error;
    }
  } finally {
    try {
      await MerchantModel.updateOne(
        { _id: merchantId, 'vendorApplicationReservation.token': lockToken },
        { $unset: { vendorApplicationReservation: 1 } },
      );
    } catch (_error) {
      // A linked Vendor is authoritative on retry; the reservation expires
      // automatically if cleanup cannot reach MongoDB.
    }
  }
}

function createMerchantStoreRouter({
  MerchantModel = Merchant,
  VendorModel = Vendor,
  protect = protectMerchant,
  rateLimitMiddleware = storeProvisioningLimiter,
  randomUUID = crypto.randomUUID,
  now = () => new Date(),
  logger = console,
} = {}) {
  const router = express.Router();

  // Kept at the existing route so authenticated clients can provision legacy
  // merchant accounts without an application form. Calling it repeatedly is safe.
  router.post('/', protect, rateLimitMiddleware, async (req, res) => {
    try {
      const result = await ensureMerchantStore({ MerchantModel, VendorModel, merchant: req.merchant, randomUUID, now });
      const { vendor } = result;
      return res.status(result.created ? 201 : 200).json({
        vendor: {
          id: vendor.id,
          name: vendor.name,
          logo: vendor.logo,
          description: vendor.description,
          approvalStatus: vendor.approvalStatus,
          status: vendor.status,
        },
      });
    } catch (error) {
      if (error?.code === 'UNAUTHENTICATED') return res.status(401).json({ message: 'Merchant not authenticated' });
      if (error?.code === 'MULTIPLE_LINKED_STORES') return res.status(409).json({ message: error.message });
      if (error?.code === 'PROVISIONING_IN_PROGRESS') return res.status(409).json({ message: 'Store provisioning is already in progress' });
      logger.error('Merchant storefront provisioning failed', { name: error?.name || 'Error', code: error?.code || 'UNSPECIFIED' });
      return res.status(500).json({ message: 'Failed to provision storefront' });
    }
  });

  return router;
}

module.exports = { createMerchantStoreRouter, ensureMerchantStore };
