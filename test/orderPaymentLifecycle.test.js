const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const merchantOrdersRouter = require('../routes/merchantOrders');
const { createCancelOrderHandler } = require('../controllers/orderController');
const { makeEarningsAvailable, voidAffiliateEarnings } = require('../services/orderFinancialService');

const oid = () => new mongoose.Types.ObjectId();

function createStore({ status = 'pending', receivedAt = null, failEarningSave = false, recoveryBalanceKsh = 0 } = {}) {
  const order = {
    _id: oid(), user: oid(), status: 'pending', vendorGroups: [],
    merchantGroups: [{ merchant: oid(), status, productIndexes: [], paymentSentAt: new Date(),
      ...(receivedAt ? { paymentReceivedAt: receivedAt } : {}) }],
    products: [], statusHistory: [],
    markModified() {},
    toObject() { return this; },
    async save() { return this; },
  };
  const earning = {
    affiliate: oid(), payableAmountKsh: 54, recoveryAppliedKsh: 0, availableAmountKsh: 0,
    reservedAmountKsh: 0, paidAmountKsh: 0, status: 'pending', history: [],
    async save() { if (failEarningSave) throw new Error('simulated financial write failure'); return this; },
  };
  const account = { recoveryBalanceKsh, history: [], async save() {} };
  let transactionTail = Promise.resolve();
  const startSession = () => ({
    async withTransaction(work) {
      const prior = transactionTail;
      let release;
      transactionTail = new Promise((resolve) => { release = resolve; });
      await prior;
      const orderBefore = structuredClone({ status: order.status, merchantGroups: order.merchantGroups, statusHistory: order.statusHistory });
      const earningBefore = structuredClone(Object.fromEntries(Object.entries(earning).filter(([, value]) => typeof value !== 'function')));
      const accountBefore = structuredClone(Object.fromEntries(Object.entries(account).filter(([, value]) => typeof value !== 'function')));
      try { await work(); }
      catch (error) {
        order.status = orderBefore.status;
        order.merchantGroups = orderBefore.merchantGroups;
        order.statusHistory = orderBefore.statusHistory;
        Object.assign(earning, earningBefore);
        Object.assign(account, accountBefore);
        throw error;
      } finally { release(); }
    },
    async endSession() {},
  });
  const matches = (filter) => {
    if (filter.user && String(filter.user) !== String(order.user)) return false;
    if (filter._id && String(filter._id) !== String(order._id)) return false;
    if (filter.status?.$in && !filter.status.$in.includes(order.status)) return false;
    const elem = filter.merchantGroups?.$elemMatch;
    if (!elem) return true;
    return order.merchantGroups.some((group) => {
      if (elem.merchant && String(elem.merchant) !== String(group.merchant)) return false;
      if (typeof elem.status === 'string' && group.status !== elem.status) return false;
      if (elem.status?.$nin && elem.status.$nin.includes(group.status)) return false;
      if (elem.status?.$in && !elem.status.$in.includes(group.status)) return false;
      if (elem.paymentSentAt?.$exists === true && !group.paymentSentAt) return false;
      if (elem.paymentReceivedAt?.$exists === false && group.paymentReceivedAt) return false;
      return true;
    });
  };
  const OrderModel = {
    findOne(filter) {
      const value = matches(filter) ? order : null;
      return { session() { return this; }, lean: async () => value, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } };
    },
    findOneAndUpdate(filter, update) {
      if (!matches(filter)) return Promise.resolve(null);
      if (update.$set?.status) order.status = update.$set.status;
      return Promise.resolve(order);
    },
  };
  const EarningModel = {
    find(filter) {
      const value = filter.status === 'pending' && earning.status === 'pending' ? [earning] : [];
      return { session() { return this; }, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } };
    },
  };
  const AccountModel = { findOneAndUpdate() { return { session() { return this; }, then(resolve, reject) { return Promise.resolve(account).then(resolve, reject); } }; } };
  const call = async (handler, req) => {
    const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handler(req, response);
    return response;
  };
  const router = merchantOrdersRouter.createMerchantOrdersRouter({
    OrderModel, protect(_req, _res, next) { next(); }, notify: async () => {}, startSession,
    availableEarnings: (orderId, merchantId, options) => makeEarningsAvailable(orderId, merchantId, { ...options, EarningModel, AccountModel }),
    voidEarnings: (orderId, merchantId, options) => voidAffiliateEarnings(orderId, merchantId, { ...options, EarningModel }),
  });
  const invokeRoute = async (path, req) => {
    const layer = router.stack.find((item) => item.route?.path === path && item.route.methods.patch);
    assert.ok(layer, `route ${path} exists`);
    const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    req.params ||= { orderId: String(order._id) };
    for (const item of layer.route.stack) await item.handle(req, response, () => {});
    return response;
  };
  const cancelOrder = createCancelOrderHandler({ OrderModel, startSession, notifyMerchantGroups: async () => {}, voidEarnings: (orderId, merchantId, options) => voidAffiliateEarnings(orderId, merchantId, { ...options, EarningModel }) });
  return { order, earning, account, startSession, call, invokeRoute, cancelOrder };
}

const paymentRequest = (store) => ({ params: { orderId: String(store.order._id) }, merchant: { _id: store.order.merchantGroups[0].merchant }, body: {} });

test('merchant cannot confirm payment for cancelled or rejected groups', async () => {
  for (const status of ['cancelled', 'rejected']) {
    const store = createStore({ status });
    const response = await store.invokeRoute('/:orderId/payment-received', paymentRequest(store));
    assert.equal(response.statusCode, 409);
    assert.equal(store.earning.status, 'pending');
    assert.equal(store.order.merchantGroups[0].paymentReceivedAt, undefined);
  }
});

test('valid confirmation releases pending earnings once and rejects duplicate confirmation', async () => {
  const store = createStore();
  const first = await store.invokeRoute('/:orderId/payment-received', paymentRequest(store));
  const second = await store.invokeRoute('/:orderId/payment-received', paymentRequest(store));
  assert.equal(first.statusCode, 200);
  assert.equal(store.earning.status, 'available');
  assert.equal(store.earning.availableAmountKsh, 54);
  assert.equal(store.earning.history.filter((entry) => entry.status === 'available').length, 1);
  assert.equal(second.statusCode, 409);
  assert.equal(store.earning.history.filter((entry) => entry.status === 'available').length, 1);
});

test('payment confirmation offsets an existing recovery balance in the same transition', async () => {
  const store = createStore({ recoveryBalanceKsh: 20 });
  const response = await store.invokeRoute('/:orderId/payment-received', paymentRequest(store));
  assert.equal(response.statusCode, 200);
  assert.equal(store.earning.status, 'available');
  assert.equal(store.earning.availableAmountKsh, 34);
  assert.equal(store.earning.recoveryAppliedKsh, 20);
  assert.equal(store.account.recoveryBalanceKsh, 0);
});

test('customer cancellation and merchant rejection are blocked after payment confirmation', async () => {
  const store = createStore({ receivedAt: new Date() });
  store.earning.status = 'available';
  store.earning.availableAmountKsh = 54;
  const cancelResponse = await store.call(store.cancelOrder, { params: { id: String(store.order._id) }, user: { _id: store.order.user } });
  assert.equal(cancelResponse.statusCode, 404);
  const rejectResponse = await store.invokeRoute('/:orderId/decision', { ...paymentRequest(store), body: { decision: 'reject', reason: 'Unavailable' } });
  assert.equal(rejectResponse.statusCode, 409);
  assert.equal(store.order.merchantGroups[0].status, 'pending');
  assert.equal(store.earning.status, 'available');
});

test('cancellation and rejection before payment confirmation still void pending earnings', async () => {
  const cancelled = createStore();
  cancelled.order.merchantGroups[0].paymentSentAt = undefined;
  const cancelResponse = await cancelled.call(cancelled.cancelOrder, { params: { id: String(cancelled.order._id) }, user: { _id: cancelled.order.user } });
  assert.equal(cancelResponse.statusCode, 200);
  assert.equal(cancelled.earning.status, 'void');

  const rejected = createStore();
  const rejectResponse = await rejected.invokeRoute('/:orderId/decision', { ...paymentRequest(rejected), body: { decision: 'reject', reason: 'Unavailable' } });
  assert.equal(rejectResponse.statusCode, 200);
  assert.equal(rejected.earning.status, 'void');
});

test('failed payment release transaction rolls back order and earning changes', async () => {
  const store = createStore({ failEarningSave: true });
  const response = await store.invokeRoute('/:orderId/payment-received', paymentRequest(store));
  assert.equal(response.statusCode, 500);
  assert.equal(store.order.merchantGroups[0].paymentReceivedAt, undefined);
  assert.equal(store.earning.status, 'pending');
  assert.equal(store.earning.availableAmountKsh, 0);
});

test('concurrent payment confirmation and cancellation leave one consistent terminal outcome', async () => {
  const store = createStore();
  const [confirmation, cancellation] = await Promise.all([
    store.invokeRoute('/:orderId/payment-received', paymentRequest(store)),
    store.call(store.cancelOrder, { params: { id: String(store.order._id) }, user: { _id: store.order.user } }),
  ]);
  const cancelled = store.order.merchantGroups[0].status === 'cancelled';
  if (cancelled) {
    assert.equal(store.order.merchantGroups[0].paymentReceivedAt, undefined);
    assert.equal(store.earning.status, 'void');
    assert.equal(cancellation.statusCode, 200);
    assert.equal(confirmation.statusCode, 409);
  } else {
    assert.ok(store.order.merchantGroups[0].paymentReceivedAt);
    assert.equal(store.earning.status, 'available');
    assert.equal(confirmation.statusCode, 200);
    assert.equal(cancellation.statusCode, 404);
  }
});
