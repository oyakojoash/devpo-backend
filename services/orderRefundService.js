const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const OrderRefund = require('../models/OrderRefund');
const AffiliateEarning = require('../models/AffiliateEarning');
const AffiliateFinancialAccount = require('../models/AffiliateFinancialAccount');
const { calculateProportionalReversal } = require('./commissionAccounting');

const refundError = (message, status = 409) => Object.assign(new Error(message), { status });

async function createOrderRefund(orderId, adminId, { lines, reason, idempotencyKey }, {
  OrderModel = Order, RefundModel = OrderRefund, EarningModel = AffiliateEarning, AccountModel = AffiliateFinancialAccount,
  startSession = () => mongoose.startSession(), now = new Date(), session: injectedSession,
} = {}) {
  if (!mongoose.isObjectIdOrHexString(orderId) || !Array.isArray(lines) || !lines.length ||
    typeof reason !== 'string' || !reason.trim() || reason.length > 1000 ||
    typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    throw refundError('Invalid refund request', 400);
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ lines, reason: reason.trim() })).digest('hex');
  const session = injectedSession || await startSession();
  let result;
  try {
    const work = async () => {
      const existing = await RefundModel.findOne({ order: orderId, idempotencyKey }).session(session);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw refundError('Idempotency-Key was already used for a different refund', 409);
        result = existing;
        return;
      }
      const order = await OrderModel.findById(orderId).session(session);
      if (!order) throw refundError('Order not found', 404);
      const merchantGroup = order.merchantGroups?.find((group) => group.productIndexes.some((index) =>
        lines.some((item) => String(order.products[index]?._id) === String(item.orderLineId))));
      if (!merchantGroup) throw refundError('No merchant order lines were selected', 400);
      if (!merchantGroup.paymentReceivedAt) throw refundError('Only payment-confirmed merchant orders can be refunded', 409);
      const refundLines = [];
      for (const requestLine of lines) {
        if (!mongoose.isObjectIdOrHexString(requestLine.orderLineId) || !Number.isSafeInteger(requestLine.quantity) || requestLine.quantity < 1) {
          throw refundError('Each refund line needs a valid orderLineId and positive whole quantity', 400);
        }
        const orderLineIndex = order.products.findIndex((item) => String(item._id) === String(requestLine.orderLineId));
        const line = orderLineIndex >= 0 ? order.products[orderLineIndex] : null;
        const refundedQuantity = Number(line?.refundedQuantity || 0);
        if (!line || !merchantGroup.productIndexes.includes(orderLineIndex) ||
          refundedQuantity + requestLine.quantity > line.quantity) throw refundError('Refund quantity exceeds the refundable order-line quantity', 409);
        const snapshot = line.commissionSnapshot;
        const refundedAmount = Number(line.refundedAmountKsh || 0);
        const amountKsh = Math.round(line.price * (refundedQuantity + requestLine.quantity)) - refundedAmount;
        const commissionKsh = snapshot ? calculateProportionalReversal(snapshot.commissionKsh, Number(line.refundedCommissionKsh || 0),
          0, line.quantity, refundedQuantity, requestLine.quantity) : 0;
        const affiliateKsh = snapshot ? calculateProportionalReversal(snapshot.affiliateKsh, Number(line.refundedAffiliateKsh || 0),
          0, line.quantity, refundedQuantity, requestLine.quantity) : 0;
        const dvepoKsh = snapshot ? calculateProportionalReversal(snapshot.dvepoKsh, Number(line.refundedDvepoKsh || 0),
          0, line.quantity, refundedQuantity, requestLine.quantity) : 0;
        line.refundedQuantity = refundedQuantity + requestLine.quantity;
        line.refundedAmountKsh = refundedAmount + amountKsh;
        line.refundedCommissionKsh = Number(line.refundedCommissionKsh || 0) + commissionKsh;
        line.refundedAffiliateKsh = Number(line.refundedAffiliateKsh || 0) + affiliateKsh;
        line.refundedDvepoKsh = Number(line.refundedDvepoKsh || 0) + dvepoKsh;
        refundLines.push({ orderLineId: line._id, quantity: requestLine.quantity, amountKsh, commissionKsh, affiliateKsh, dvepoKsh });
        if (snapshot && affiliateKsh > 0) {
          const earning = await EarningModel.findOne({ order: order._id, orderLineId: line._id }).session(session);
          if (earning) {
            if (Number(earning.reservedAmountKsh || 0) > 0) throw refundError('Resolve the pending affiliate payout before refunding this order line', 409);
            earning.refundAmountKsh = Number(earning.refundAmountKsh || 0) + affiliateKsh;
            earning.payableAmountKsh = earning.grossAmountKsh - earning.refundAmountKsh;
            const recoveredFromAvailable = Math.min(Number(earning.availableAmountKsh || 0), affiliateKsh);
            earning.availableAmountKsh -= recoveredFromAvailable;
            const newRecovery = Math.max(0, earning.paidAmountKsh - earning.payableAmountKsh);
            const recovery = Math.max(0, newRecovery - (earning.recoveryAmountKsh || 0));
            earning.recoveryAmountKsh = newRecovery;
            earning.status = earning.status === 'pending' && earning.payableAmountKsh > 0
              ? 'pending' : earning.availableAmountKsh > 0 ? 'available' : 'adjusted';
            earning.history.push({ status: 'adjusted', amountKsh: affiliateKsh, occurredAt: now, reference: String(order._id) });
            await earning.save({ session });
            if (recovery > 0) {
              const account = await AccountModel.findOneAndUpdate(
                { affiliate: earning.affiliate },
                { $setOnInsert: { affiliate: earning.affiliate, recoveryBalanceKsh: 0, history: [] },
                  $inc: { recoveryBalanceKsh: recovery },
                  $push: { history: { type: 'refund_recovery', amountKsh: recovery, order: order._id, occurredAt: now } } },
                { upsert: true, new: true, session },
              );
              void account;
            }
          }
        }
      }
      order.statusHistory.push({ status: 'refund_recorded', actorType: 'admin', actorId: adminId, changedAt: now });
      await order.save({ session });
      [result] = await RefundModel.create([{
        order: order._id, merchant: merchantGroup.merchant, requestedBy: adminId,
        idempotencyKey, fingerprint, lines: refundLines,
        totalAmountKsh: refundLines.reduce((sum, item) => sum + item.amountKsh, 0), reason: reason.trim(), createdAt: now,
      }], { session });
    };
    if (injectedSession) await work(); else await session.withTransaction(work);
    return result;
  } finally { if (!injectedSession) await session.endSession(); }
}

module.exports = { refundError, createOrderRefund };
