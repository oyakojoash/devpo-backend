const { test } = require('node:test');
const assert = require('node:assert/strict');
const Product = require('../models/Product');
const Vendor = require('../models/Vendor');
const Merchant = require('../models/Merchant');
const MerchantProduct = require('../models/MerchantProduct');
const router = require('../routes/products');

const id = (last) => `507f1f77bcf86cd7994390${last}`;
const ownerA = id('01');
const ownerB = id('02');
const missingOwner = id('03');

function makeProduct(last, merchant, extra = {}) {
  return {
    _id: id(last), name: `Item ${last}`, description: 'Merchant item', category: 'General',
    model: 'retail', status: 'active', archivedAt: null, currency: 'KES',
    images: ['https://cdn.example.test/item.jpg'], retail: { price: 25, stock: 3 }, merchant,
    createdAt: new Date(`2026-01-${last}T00:00:00.000Z`), ...extra,
  };
}

function matches(product, filter = {}) {
  if (filter.merchant?.$in && !filter.merchant.$in.map(String).includes(String(product.merchant))) return false;
  if (filter.model && product.model !== filter.model) return false;
  if (filter.status && product.status !== filter.status) return false;
  if (filter.archivedAt === null && product.archivedAt !== null) return false;
  if (filter['retail.stock']?.$gt !== undefined && !(product.retail?.stock > filter['retail.stock'].$gt)) return false;
  if (filter.category && product.category !== filter.category) return false;
  if (filter.name?.$regex && !new RegExp(filter.name.$regex, filter.name.$options).test(product.name)) return false;
  return true;
}

function query(rows) {
  const state = { rows, offset: 0, count: rows.length };
  const result = {
    select() { return this; },
    sort() { return this; },
    skip(value) { state.offset = value; return this; },
    limit(value) { state.count = value; return this; },
    lean: async () => state.rows.slice(state.offset, state.offset + state.count),
  };
  return result;
}

function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

async function call(method, path, req) {
  const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
  assert.ok(layer, `Expected ${method.toUpperCase()} ${path}`);
  const res = response();
  for (const handler of layer.route.stack.map((item) => item.handle)) {
    let nextCalled = false;
    await handler(req, res, () => { nextCalled = true; });
    if (!nextCalled || res.body !== undefined) break;
  }
  return res;
}

function installCatalog(t, { merchants = [], vendors = [], merchantProducts = [], legacyProducts = [] } = {}) {
  const originals = {
    productCount: Product.countDocuments, productFind: Product.find,
    vendorFind: Vendor.find, vendorExists: Vendor.exists,
    merchantFind: Merchant.find, merchantFindById: Merchant.findById,
    merchantDistinct: MerchantProduct.distinct, merchantCount: MerchantProduct.countDocuments,
    merchantFindProducts: MerchantProduct.find, merchantFindOne: MerchantProduct.findOne,
  };
  Product.countDocuments = async (filter) => legacyProducts.filter((product) => {
    if (filter.vendorId?.$in && !filter.vendorId.$in.includes(product.vendorId)) return false;
    if (filter.vendorId && !filter.vendorId.$in && product.vendorId !== filter.vendorId) return false;
    if (filter.name?.$regex && !new RegExp(filter.name.$regex, filter.name.$options).test(product.name)) return false;
    if (filter._id?.$exists === false) return false;
    return true;
  }).length;
  Product.find = (filter) => query(legacyProducts.filter((product) => {
    if (filter.vendorId?.$in && !filter.vendorId.$in.includes(product.vendorId)) return false;
    if (filter.name?.$regex && !new RegExp(filter.name.$regex, filter.name.$options).test(product.name)) return false;
    if (filter._id?.$exists === false) return false;
    return true;
  }));
  Vendor.find = (filter) => {
    if (filter?.$or) {
      const publicRows = vendors.filter((vendor) => (
        (vendor.approvalStatus === 'approved' && vendor.status === 'active') ||
        (vendor.approvalStatus === undefined && vendor.status === undefined)
      ) && vendor.settings?.store?.visible !== false);
      return { distinct: async () => [...new Set(publicRows.map((vendor) => vendor.id))] };
    }
    return {
      select() { return this; },
      lean: async () => vendors.filter((vendor) => filter.merchantId?.$in?.map(String).includes(String(vendor.merchantId))),
    };
  };
  Vendor.exists = async (filter) => vendors.some((vendor) => vendor.id === filter.id && (
    (vendor.approvalStatus === 'approved' && vendor.status === 'active') ||
    (vendor.approvalStatus === undefined && vendor.status === undefined)
  ) && vendor.settings?.store?.visible !== false) ? { _id: 'vendor-doc' } : null;
  Merchant.find = (filter) => ({
    select() { return this; },
    lean: async () => merchants.filter((merchant) => filter._id.$in.map(String).includes(String(merchant._id))),
  });
  Merchant.findById = (merchantId) => ({
    select() { return this; },
    lean: async () => merchants.find((merchant) => String(merchant._id) === String(merchantId)) || null,
  });
  MerchantProduct.distinct = async (_field, filter) => [...new Set(merchantProducts.filter((product) => matches(product, filter)).map((product) => String(product.merchant)))];
  MerchantProduct.countDocuments = async (filter) => merchantProducts.filter((product) => matches(product, filter)).length;
  MerchantProduct.find = (filter) => query(merchantProducts.filter((product) => matches(product, filter)));
  MerchantProduct.findOne = (filter) => ({
    select() { return this; },
    lean: async () => merchantProducts.find((product) => String(product._id) === filter._id && matches(product, filter)) || null,
  });
  t.after(() => {
    Product.countDocuments = originals.productCount;
    Product.find = originals.productFind;
    Vendor.find = originals.vendorFind;
    Vendor.exists = originals.vendorExists;
    Merchant.find = originals.merchantFind;
    Merchant.findById = originals.merchantFindById;
    MerchantProduct.distinct = originals.merchantDistinct;
    MerchantProduct.countDocuments = originals.merchantCount;
    MerchantProduct.find = originals.merchantFindProducts;
    MerchantProduct.findOne = originals.merchantFindOne;
  });
}

test('public catalogue includes linked products and uses a safe fallback for a valid Merchant without a Vendor', async (t) => {
  const productA = makeProduct('11', ownerA);
  const productB = makeProduct('12', ownerB);
  installCatalog(t, {
    merchants: [{ _id: ownerA, name: 'A Store Owner' }, { _id: ownerB, name: 'B Store Owner' }],
    vendors: [{ id: 'store-a', name: 'A Store', logo: '/logo.png', merchantId: ownerA, approvalStatus: 'approved', status: 'active' }],
    merchantProducts: [productA, productB, makeProduct('13', missingOwner)],
  });

  const listed = await call('get', '/', { query: {}, cookies: {}, get: () => undefined });
  assert.equal(listed.body.totalResults, 2);
  assert.equal(listed.body.products[0].vendorId, 'store-a');
  assert.equal(listed.body.products[1].vendorId, `merchant-store-${ownerB}`);
  assert.deepEqual(listed.body.products[1].vendor, { id: `merchant-store-${ownerB}`, name: 'B Store Owner', logo: '' });
  assert.equal(Object.hasOwn(listed.body.products[1], 'merchant'), false);

  const detail = await call('get', '/:id', { params: { id: `mp_${productB._id}` }, query: {}, cookies: {}, get: () => undefined });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.body.vendorId, `merchant-store-${ownerB}`);

  const orphanDetail = await call('get', '/:id', { params: { id: `mp_${id('13')}` }, query: {}, cookies: {}, get: () => undefined });
  assert.equal(orphanDetail.statusCode, 404);
});

test('public catalogue excludes ineligible product models and states and keeps Vendor visibility restrictions', async (t) => {
  const eligible = makeProduct('21', ownerA);
  const hiddenOwner = id('04');
  const suspendedOwner = id('05');
  const pendingOwner = id('06');
  const hidden = makeProduct('22', hiddenOwner);
  const suspended = makeProduct('23', suspendedOwner);
  const pending = makeProduct('24', pendingOwner);
  installCatalog(t, {
    merchants: [ownerA, hiddenOwner, suspendedOwner, pendingOwner].map((_id, index) => ({ _id, name: `Merchant ${index}` })),
    vendors: [
      { id: 'public', merchantId: ownerA, approvalStatus: 'approved', status: 'active' },
      { id: 'hidden', merchantId: hiddenOwner, approvalStatus: 'approved', status: 'active', settings: { store: { visible: false } } },
      { id: 'suspended', merchantId: suspendedOwner, approvalStatus: 'approved', status: 'suspended' },
      { id: 'pending', merchantId: pendingOwner, approvalStatus: 'pending', status: 'suspended' },
    ],
    merchantProducts: [
      eligible, hidden, suspended, pending,
      makeProduct('25', ownerA, { status: 'inactive' }),
      makeProduct('26', ownerA, { status: 'draft' }),
      makeProduct('27', ownerA, { archivedAt: new Date() }),
      makeProduct('28', ownerA, { retail: { price: 25, stock: 0 } }),
      makeProduct('29', ownerA, { model: 'wholesale', retail: undefined, wholesale: { stock: 10 } }),
    ],
  });

  const listed = await call('get', '/', { query: {}, cookies: {}, get: () => undefined });
  assert.equal(listed.body.totalResults, 1);
  assert.equal(listed.body.products[0]._id, `mp_${eligible._id}`);
});

test('legacy catalogue serialization and mixed pagination remain stable', async (t) => {
  const legacy = { _id: id('31'), name: 'Legacy', price: 10, image: 'legacy.png', description: 'Old item', vendorId: 'legacy-store' };
  const merchantA = makeProduct('32', ownerA);
  const merchantB = makeProduct('33', ownerB);
  installCatalog(t, {
    merchants: [{ _id: ownerA, name: 'A' }, { _id: ownerB, name: 'B' }],
    vendors: [
      { id: 'legacy-store', name: 'Legacy Store' },
      { id: 'store-a', name: 'A', merchantId: ownerA, approvalStatus: 'approved', status: 'active' },
    ],
    merchantProducts: [merchantA, merchantB],
    legacyProducts: [legacy],
  });

  const pageOne = await call('get', '/', { query: { page: '1', limit: '2' }, cookies: {}, get: () => undefined });
  assert.equal(pageOne.body.totalResults, 3);
  assert.equal(pageOne.body.totalPages, 2);
  assert.deepEqual(pageOne.body.products.map((product) => product.sourceType), ['product', 'merchantProduct']);
  assert.equal(pageOne.body.products[0].available, true);
  assert.equal(pageOne.body.products[1].productType, 'retail');

  const pageTwo = await call('get', '/', { query: { page: '2', limit: '2' }, cookies: {}, get: () => undefined });
  assert.deepEqual(pageTwo.body.products.map((product) => product._id), [`mp_${merchantB._id}`]);
});
