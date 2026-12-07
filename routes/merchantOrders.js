const express = require('express');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const MerchantProduct = require('../models/MerchantProduct');
const { protectMerchant } = require('../middleware/protectMerchant');
const { notifyCustomer } = require('../services/orderNotifications');
const { makeEarningsAvailable, voidAffiliateEarnings } = require('../services/orderFinancialService');
const { merchantFinancialSummary } = require('../services/financialReportingService');

const transitions = {
  accepted: ['processing'],
  processing: ['dispatched'],
  dispatched: ['delivered'],
};

function createMerchantOrdersRouter({
  OrderModel = Order, MerchantProductModel = MerchantProduct, protect = protectMerchant,
  notify = notifyCustomer, availableEarnings = makeEarningsAvailable, voidEarnings = voidAffiliateEarnings,
  financialSummary = merchantFinancialSummary, startSession = () => mongoose.startSession(),
} = {}) {
const router = express.Router();

router.get('/financials', protect, async (req, res) => {
  try {
    const summary = await financialSummary(req.merchant._id, req.query);
    return res.json({ financials: summary });
  } catch (error) {
    return res.status(error.status || 500).json({ message: error.status ? error.message : 'Failed to load merchant financial summary' });
  }
});

router.get('/', protect, async (req, res) => {
  try {
    const rows = await OrderModel.find({ 'merchantGroups.merchant': req.merchant._id })
      .sort({ createdAt: -1 }).limit(100).lean();
    return res.json(rows.map((order) => ({
      ...order,
      products: order.products.filter((line) => String(line.ownerId) === String(req.merchant._id)),
      merchantGroups: order.merchantGroups.filter((group) => String(group.merchant) === String(req.merchant._id)),
    })));
  } catch (_error) { return res.status(500).json({ message: 'Failed to fetch Merchant orders' }); }
});

router.patch('/:orderId/decision', protect, async (req, res) => {
  const { decision, reason = '' } = req.body || {};
  if (!['accept', 'reject'].includes(decision) || (decision === 'reject' && (typeof reason !== 'string' || !reason.trim() || reason.length > 1000))) {
    return res.status(400).json({ message: 'Choose accept or provide a rejection reason' });
  }
  const session = await startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const order = await OrderModel.findOne({ _id: req.params.orderId, merchantGroups: { $elemMatch: {
        merchant: req.merchant._id, status: 'pending', paymentReceivedAt: { $exists: false },
      } } }).session(session);
      if (!order) return;
      const group = order.merchantGroups.find((item) => String(item.merchant) === String(req.merchant._id));
      const nextStatus = decision === 'accept' ? 'accepted' : 'rejected';
      group.status = nextStatus;
      if (order.merchantGroups.length === 1 && order.vendorGroups.length === 0) order.status = nextStatus;
      order.statusHistory.push({ status: nextStatus, actorType: 'merchant', actorId: req.merchant._id, changedAt: new Date() });
      if (decision === 'reject') group.rejectionReason = reason.trim();
      if (decision === 'reject') {
        for (const index of group.productIndexes) {
          const line = order.products[index];
          if (line?.sourceType !== 'merchantProduct' || line.stockRestored) continue;
          line.stockRestored = true;
          const stockPath = 'retail.stock';
          await MerchantProductModel.updateOne({ _id: line.productId, merchant: req.merchant._id }, [
            { $set: { [stockPath]: { $add: [`$${stockPath}`, line.quantity] }, status: { $cond: [{ $eq: [{ $add: [`$${stockPath}`, line.quantity] }, 0] }, '$status', { $cond: [{ $eq: ['$status', 'out of stock'] }, 'active', '$status'] }] } } },
          ], { session });
        }
        await voidEarnings(order._id, req.merchant._id, { session });
      }
      order.markModified('products');
      order.markModified('merchantGroups');
      await order.save({ session });
      result = order.toObject();
    });
    if (!result) return res.status(409).json({ message: 'Order is not awaiting your decision' });
    const decisionLabel = decision === 'accept' ? 'accepted' : 'rejected';
    await notify(result, `Merchant ${decisionLabel} your order`, `The Merchant has ${decisionLabel} order ${result._id}${decision === 'reject' ? `: ${reason.trim()}` : '.'}`);
    return res.json({ order: result });
  } catch (_error) { return res.status(500).json({ message: 'Failed to update order decision' }); }
  finally { await session.endSession(); }
});

router.patch('/:orderId/status', protect, async (req, res) => {
  const { status } = req.body || {};
  const session = await startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const order = await OrderModel.findOne({ _id: req.params.orderId, merchantGroups: { $elemMatch: { merchant: req.merchant._id } } }).session(session);
      if (!order) return;
      const group = order.merchantGroups.find((item) => String(item.merchant) === String(req.merchant._id));
      if (!transitions[group.status]?.includes(status)) return;
      group.status = status;
      if (order.merchantGroups.length === 1 && order.vendorGroups.length === 0) order.status = status;
      order.statusHistory.push({ status, actorType: 'merchant', actorId: req.merchant._id, changedAt: new Date() });
      await order.save({ session });
      result = order.toObject();
    });
    if (!result) return res.status(409).json({ message: 'Invalid order status transition' });
    await notify(result, 'Order progress updated', `Order ${result._id} is now ${status}.`);
    return res.json({ order: result });
  } catch (_error) { return res.status(500).json({ message: 'Failed to update order status' }); }
  finally { await session.endSession(); }
});

router.patch('/:orderId/payment-instructions', protect, async (req, res) => {
  const { instruction = '', link = '' } = req.body || {};
  if (typeof instruction !== 'string' || instruction.length > 2000 || typeof link !== 'string' || link.length > 2048 || (link && !/^https:\/\//i.test(link))) {
    return res.status(400).json({ message: 'Invalid payment instructions or link' });
  }
  const order = await OrderModel.findOneAndUpdate(
    { _id: req.params.orderId, merchantGroups: { $elemMatch: { merchant: req.merchant._id, status: { $nin: ['rejected', 'cancelled'] } } } },
    { $set: { 'merchantGroups.$.paymentInstruction': instruction.trim(), 'merchantGroups.$.paymentLink': link.trim() } },
    { new: true, runValidators: true },
  );
  if (!order) return res.status(404).json({ message: 'Order not found' });
  order.statusHistory.push({ status: 'payment_instructions_updated', actorType: 'merchant', actorId: req.merchant._id, changedAt: new Date() });
  await order.save();
  await notify(order, 'Payment instructions updated', `Payment instructions are available for order ${order._id}.`);
  return res.json({ order, merchantGroup: order.merchantGroups.find((item) => String(item.merchant) === String(req.merchant._id)) });
});

router.patch('/:orderId/payment-received', protect, async (req, res) => {
  const session = await startSession();
  let order;
  try {
    await session.withTransaction(async () => {
      order = await OrderModel.findOne({ _id: req.params.orderId, merchantGroups: { $elemMatch: {
        merchant: req.merchant._id,
        paymentSentAt: { $exists: true },
        paymentReceivedAt: { $exists: false },
        status: { $nin: ['cancelled', 'rejected'] },
      } } }).session(session);
      if (!order) return;
      const group = order.merchantGroups.find((item) => String(item.merchant) === String(req.merchant._id));
      group.paymentReceivedAt = new Date();
      group.paymentConfirmedAt = group.paymentReceivedAt;
      order.statusHistory.push({ status: 'payment_received', actorType: 'merchant', actorId: req.merchant._id, changedAt: group.paymentReceivedAt });
      await order.save({ session });
      await availableEarnings(order._id, req.merchant._id, { now: group.paymentReceivedAt, session });
    });
    if (!order) return res.status(409).json({ message: 'Payment Sent has not been recorded or payment is already confirmed' });
    await notify(order, 'Merchant confirmed payment receipt', `The Merchant manually confirmed receipt of payment for order ${order._id}.`);
    return res.json({ order });
  } catch (_error) { return res.status(500).json({ message: 'Failed to confirm payment' }); }
  finally { await session.endSession(); }
});

return router;
}

const router = createMerchantOrdersRouter();
module.exports = router;
module.exports.createMerchantOrdersRouter = createMerchantOrdersRouter;
