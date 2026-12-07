'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REQUIRED_INDEXES,
} = require('../utils/financialIndexReadiness');
const {
  EXPECTED_DATABASE, EXPECTED_HOST, MODELS, parseArguments, inspectTarget, schemaIndexSpecs,
  duplicatePipeline, malformedUniqueValuesPipeline, provision, main,
} = require('../scripts/migrateAffiliateFinancialIndexes');

const HOST = EXPECTED_HOST;
const URI = `mongodb+srv://user:secret@${HOST}/dvepo`;
const ARGS = [`--expect-host=${HOST}`];

function makeDb({ existing = [], duplicates = {}, malformed = {}, failCreateIndexOnce = null } = {}) {
  const collections = new Map(existing.map((name) => [name, { indexes: [], documents: [] }]));
  const state = { createdCollections: [], createdIndexes: [], aggregateCalls: 0 };
  const collection = (name) => ({
    listIndexes: () => ({ toArray: async () => [...collections.get(name).indexes] }),
    aggregate: (pipeline) => {
      state.aggregateCalls += 1;
      if (pipeline.some((stage) => stage.$match?.$expr)) {
        const bad = malformed[name] || 0;
        return { toArray: async () => bad ? [{ _id: 'malformed' }] : [] };
      }
      const group = pipeline.find((stage) => stage.$group)?.$group;
      const key = Object.keys(group?._id || {}).join(',');
      const amount = duplicates[`${name}:${key}`] || 0;
      return { toArray: async () => amount ? [{ count: amount }] : [] };
    },
    async createIndex(key, options) {
      if (failCreateIndexOnce && state.createdIndexes.length === failCreateIndexOnce.after) {
        failCreateIndexOnce = null;
        throw new Error('mock createIndex failure');
      }
      const index = { key, ...options };
      collections.get(name).indexes.push(index);
      state.createdIndexes.push({ collection: name, index });
      return options.name;
    },
  });
  const db = {
    databaseName: EXPECTED_DATABASE,
    listCollections: ({ name }) => ({ hasNext: async () => collections.has(name) }),
    collection,
    async createCollection(name) {
      collections.set(name, { indexes: [], documents: [] });
      state.createdCollections.push(name);
      return collection(name);
    },
  };
  return { db, state, collections };
}

test('requires production target, explicit expected host, and execution confirmations', () => {
  assert.throws(() => parseArguments([]), /--expect-host/);
  assert.throws(() => parseArguments(['--expect-host=localhost']), /must be/);
  assert.throws(() => parseArguments(['--expect-host=cluster.example.com']), /must be/);
  assert.throws(() => parseArguments([...ARGS, '--execute']), /--confirm-production/);
  assert.deepEqual(parseArguments([...ARGS, '--execute', '--confirm-production']), {
    execute: true, confirmProduction: true, expectedHost: HOST,
  });
  assert.throws(() => inspectTarget(URI, parseArguments(ARGS), 'development'), /NODE_ENV=production/);
  assert.throws(() => inspectTarget(`mongodb://localhost/dvepo`, parseArguments(ARGS), 'production'), /Atlas hostname/);
  assert.throws(() => inspectTarget(`mongodb+srv://${HOST}/other`, parseArguments(ARGS), 'production'), /exactly dvepo/);
  assert.deepEqual(inspectTarget(URI, parseArguments(ARGS), 'production'), { host: HOST, database: EXPECTED_DATABASE });
  assert.throws(() => inspectTarget('mongodb+srv://localhost/dvepo', { expectedHost: 'localhost' }, 'production'), /configured production MongoDB Atlas hostname/);
});

test('model indexes match readiness definitions and preserve the payment partial filter', () => {
  assert.equal(MODELS.reduce((count, model) => count + schemaIndexSpecs(model).length, 0), 11);
  for (const model of MODELS) assert.deepEqual(schemaIndexSpecs(model), REQUIRED_INDEXES[model.modelName]);
  const payment = schemaIndexSpecs(MODELS.find((model) => model.modelName === 'AffiliatePayout'))
    .find((index) => index.name === 'uniq_affiliate_payout_payment_reference');
  assert.deepEqual(payment.partialFilterExpression, { paymentReference: { $type: 'string' } });
  assert.deepEqual(duplicatePipeline(payment)[0], { $match: payment.partialFilterExpression });
});

test('duplicate and malformed-value pipelines exactly match every unique index definition', () => {
  const bsonTypes = {
    customer: 'objectId',
    product: 'objectId',
    order: 'objectId',
    orderLineId: 'objectId',
    affiliate: 'objectId',
    idempotencyKey: 'string',
  };
  const uniqueIndexes = MODELS.flatMap((model) => schemaIndexSpecs(model)
    .filter((index) => index.unique)
    .map((index) => ({ model, index })));

  assert.equal(uniqueIndexes.length, 6);
  for (const { model, index } of uniqueIndexes) {
    const fields = Object.keys(index.key);
    const expectedDuplicatePipeline = [
      ...(index.partialFilterExpression ? [{ $match: index.partialFilterExpression }] : []),
      {
        $group: {
          _id: Object.fromEntries(fields.map((field) => [field, `$${field}`])),
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 1 },
    ];
    assert.deepEqual(duplicatePipeline(index), expectedDuplicatePipeline, `${index.name} duplicate pipeline`);

    const expectedMalformedConditions = fields.map((field) => {
      const isArray = { $isArray: `$${field}` };
      if (index.partialFilterExpression && Object.hasOwn(index.partialFilterExpression, field)) return isArray;
      assert.ok(bsonTypes[field], `missing expected BSON type for ${model.modelName}.${field}`);
      return { $or: [isArray, { $ne: [{ $type: `$${field}` }, bsonTypes[field]] }] };
    });
    assert.deepEqual(malformedUniqueValuesPipeline(model, index), [
      { $match: { $expr: { $or: expectedMalformedConditions } } },
      { $limit: 1 },
    ], `${index.name} malformed-value pipeline`);
  }

  const paymentReference = uniqueIndexes.find(({ index }) => index.name === 'uniq_affiliate_payout_payment_reference').index;
  assert.deepEqual(paymentReference.partialFilterExpression, { paymentReference: { $type: 'string' } });
  assert.deepEqual(duplicatePipeline(paymentReference)[0], {
    $match: { paymentReference: { $type: 'string' } },
  });
  assert.deepEqual(malformedUniqueValuesPipeline(
    MODELS.find((model) => model.modelName === 'AffiliatePayout'), paymentReference,
  )[0].$match.$expr.$or, [{ $isArray: '$paymentReference' }]);
});

test('provisions only missing collections and exact indexes, then is idempotent', async () => {
  const { db, state, collections } = makeDb({ existing: ['affiliatepayouts'] });
  collections.get('affiliatepayouts').documents.push({ _id: 'keep' });
  const first = await provision(db);
  assert.equal(first.verified, true);
  assert.deepEqual(state.createdCollections.sort(), ['affiliateattributions', 'affiliateearnings', 'affiliatefinancialaccounts', 'orderrefunds']);
  assert.equal(state.createdIndexes.length, 11);
  assert.equal(collections.get('affiliatepayouts').documents[0]._id, 'keep');
  const second = await provision(db);
  assert.deepEqual(second.createdCollections, []);
  assert.deepEqual(second.createdIndexes, []);
  assert.equal(second.verified, true);
});

test('conflicting definitions and unique duplicates abort before any writes', async () => {
  const conflictDb = makeDb({ existing: ['affiliateattributions'] });
  conflictDb.collections.get('affiliateattributions').indexes.push({
    name: 'uniq_customer_product_affiliate_attribution', key: { customer: 1, product: 1 }, unique: false,
  });
  await assert.rejects(provision(conflictDb.db), /conflicts with the required definition/);
  assert.deepEqual(conflictDb.state.createdCollections, []);
  assert.deepEqual(conflictDb.state.createdIndexes, []);

  const duplicateDb = makeDb({
    existing: ['affiliatepayouts'],
    duplicates: { 'affiliatepayouts:affiliate,idempotencyKey': 1 },
  });
  await assert.rejects(provision(duplicateDb.db), /Duplicate values prevent unique index/);
  assert.deepEqual(duplicateDb.state.createdCollections, []);
  assert.deepEqual(duplicateDb.state.createdIndexes, []);
});

test('unique preflight rejects arrays and detects duplicate valid scalar keys', async () => {
  const payout = MODELS.find((model) => model.modelName === 'AffiliatePayout');
  const unique = schemaIndexSpecs(payout).find((index) => index.name === 'uniq_affiliate_payout_idempotency');
  assert.equal(malformedUniqueValuesPipeline(payout, unique)[0].$match.$expr.$or.length, 2);
  const malformedDb = makeDb({ existing: ['affiliatepayouts'], malformed: { affiliatepayouts: 1 } });
  await assert.rejects(provision(malformedDb.db), /Malformed indexed field values/);
  assert.deepEqual(malformedDb.state.createdIndexes, []);
  assert.deepEqual(malformedDb.state.createdCollections, []);

  const duplicateDb = makeDb({ existing: ['affiliatepayouts'], duplicates: { 'affiliatepayouts:affiliate,idempotencyKey': 2 } });
  await assert.rejects(provision(duplicateDb.db), /Duplicate values prevent unique index/);
  assert.deepEqual(duplicateDb.state.createdIndexes, []);
});

test('recognizes an already-existing compatible index without replacing it', async () => {
  const { db, state, collections } = makeDb({ existing: ['affiliateattributions'] });
  const compatible = schemaIndexSpecs(MODELS[0])[0];
  collections.get('affiliateattributions').indexes.push(compatible);
  const result = await provision(db, [MODELS[0]]);
  assert.equal(result.verified, true);
  assert.equal(state.createdIndexes.length, 1);
  assert.ok(collections.get('affiliateattributions').indexes.includes(compatible));
});

test('resumes after collection creation and after an index creation failure', async () => {
  const afterCollections = makeDb({ failCreateIndexOnce: { after: 0 } });
  await assert.rejects(provision(afterCollections.db), /mock createIndex failure/);
  assert.deepEqual(afterCollections.state.createdCollections.sort(), [
    'affiliateattributions', 'affiliateearnings', 'affiliatefinancialaccounts', 'affiliatepayouts', 'orderrefunds',
  ]);
  assert.equal((await provision(afterCollections.db)).verified, true);

  const afterSomeIndexes = makeDb({ failCreateIndexOnce: { after: 3 } });
  await assert.rejects(provision(afterSomeIndexes.db), /mock createIndex failure/);
  assert.equal(afterSomeIndexes.state.createdIndexes.length, 3);
  assert.equal((await provision(afterSomeIndexes.db)).verified, true);
  assert.equal(afterSomeIndexes.state.createdIndexes.length, 11);
});

test('dry run never connects and never logs the URI', async () => {
  let connected = false;
  const logs = [];
  const result = await main({
    argv: ARGS,
    env: { MONGO_URI: URI, NODE_ENV: 'production' },
    connection: { async connect() { connected = true; } },
    logger: { log(message) { logs.push(message); } },
  });
  assert.equal(result.dryRun, true);
  assert.equal(connected, false);
  assert.ok(!logs.join('\n').includes('secret'));
});
