const mongoose = require('mongoose');
const AffiliateEarning = require('../models/AffiliateEarning');
const AffiliatePayout = require('../models/AffiliatePayout');

const payoutError = (message, status = 409) => Object.assign(new Error(message), { status });

async function requestPayout(affiliateId, amountKsh, idempotencyKey, {
  EarningModel = AffiliateEarning, PayoutModel = AffiliatePayout, startSession = () => mongoose.startSession(), now = new Date(), session: injectedSession,
} = {}) {
  if (!Number.isSafeInteger(amountKsh) || amountKsh < 1) throw payoutError('Payout amount must be a positive whole KSh amount', 400);
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) throw payoutError('A valid Idempotency-Key is required', 400);
  const session = injectedSession || await startSession();
  let result;
  try {
    const work = async () => {
      const existing = await PayoutModel.findOne({ affiliate: affiliateId, idempotencyKey }).session(session);
      if (existing) { result = existing; return; }
      const query = EarningModel.find({ affiliate: affiliateId, status: { $in: ['available', 'payout_pending'] }, availableAmountKsh: { $gt: 0 } }).sort({ createdAt: 1, _id: 1 }).session(session);
      const earnings = await query;
      const available = earnings.reduce((sum, earning) => sum + earning.availableAmountKsh, 0);
      if (amountKsh > available) throw payoutError('Payout amount exceeds your available balance', 400);
      let remaining = amountKsh;
      const allocations = [];
      for (const earning of earnings) {
        if (!remaining) break;
        const allocated = Math.min(remaining, earning.availableAmountKsh);
        earning.availableAmountKsh -= allocated;
        earning.reservedAmountKsh += allocated;
        earning.status = 'payout_pending';
        earning.history.push({ status: 'payout_pending', amountKsh: allocated, occurredAt: now });
        await earning.save({ session });
        allocations.push({ earning: earning._id, amountKsh: allocated });
        remaining -= allocated;
      }
      [result] = await PayoutModel.create([{
        affiliate: affiliateId, amountKsh, idempotencyKey, allocations,
        status: 'pending', history: [{ status: 'pending', actor: affiliateId, occurredAt: now, note: 'Payout requested' }],
      }], { session });
    };
    if (injectedSession) await work(); else await session.withTransaction(work);
    return result;
  } finally { if (!injectedSession) await session.endSession(); }
}

async function transitionPayout(payoutId, action, actorId, paymentReference, {
  PayoutModel = AffiliatePayout, EarningModel = AffiliateEarning, startSession = () => mongoose.startSession(), now = new Date(), session: injectedSession,
} = {}) {
  const transitions = { approve: ['pending', 'approved'], reject: ['pending', 'rejected'], complete: ['approved', 'paid'] };
  if (!transitions[action]) throw payoutError('Invalid payout action', 400);
  if (action === 'complete' && (typeof paymentReference !== 'string' || !paymentReference.trim() || paymentReference.length > 200)) {
    throw payoutError('A payment reference is required to complete a payout', 400);
  }
  const session = injectedSession || await startSession();
  let payout;
  try {
    const work = async () => {
      payout = await PayoutModel.findById(payoutId).session(session);
      if (!payout) throw payoutError('Payout not found', 404);
      const [expected, next] = transitions[action];
      if (payout.status !== expected) throw payoutError(`Payout cannot transition from ${payout.status} to ${next}`);
      payout.status = next;
      payout.reviewedBy = actorId;
      payout.reviewedAt = now;
      if (action === 'complete') { payout.paymentReference = paymentReference.trim(); payout.completedAt = now; }
      payout.history.push({ status: next, actor: actorId, occurredAt: now, note: action === 'complete' ? 'Payout marked paid with payment reference' : '' });
      await payout.save({ session });
      if (action !== 'approve') {
        for (const allocation of payout.allocations) {
          const earning = await EarningModel.findById(allocation.earning).session(session);
          if (!earning) throw payoutError('Payout earning allocation is inconsistent');
          earning.reservedAmountKsh -= allocation.amountKsh;
          if (action === 'reject') earning.availableAmountKsh += allocation.amountKsh;
          else earning.paidAmountKsh += allocation.amountKsh;
          earning.status = earning.reservedAmountKsh > 0 ? 'payout_pending' : earning.availableAmountKsh > 0 ? 'available' : 'paid';
          earning.history.push({ status: earning.status, amountKsh: allocation.amountKsh, occurredAt: now, reference: payout.paymentReference });
          await earning.save({ session });
        }
      }
    };
    if (injectedSession) await work(); else await session.withTransaction(work);
    return payout;
  } finally { if (!injectedSession) await session.endSession(); }
}

module.exports = { payoutError, requestPayout, transitionPayout };
