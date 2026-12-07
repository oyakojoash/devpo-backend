'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EXPECTED_DATABASE, EXPECTED_HOST, MODELS, parseArguments, inspectTarget, schemaIndexSpecs,
  inspect, provision, main,
} = require('../scripts/migrateAffiliateAnalyticsIndexes');

const URI = `mongodb+srv://user:secret@${EXPECTED_HOST}/dvepo`;
const EXEC_ARGS = ['--execute', '--confirm-production', `--expect-database=${EXPECTED_DATABASE}`];

function makeDb(existingCollections = []) {
  const collections = new Map(existingCollections.map((name) => [name, { indexes: [], docs: [] }]));
  const writes = { collections: [], indexes: [] };
  const db = {
    databaseName: EXPECTED_DATABASE,
    listCollections: ({ name }) => ({ hasNext: async () => collections.has(name) }),
    async createCollection(name) {
      if (collections.has(name)) throw new Error('already exists');
      collections.set(name, { indexes: [], docs: [] }); writes.collections.push(name);
    },
    collection(name) {
      const state = collections.get(name);
      return {
        listIndexes: () => ({ toArray: async () => [...state.indexes] }),
        aggregate: () => ({ toArray: async () => [] }),
        async createIndex(key, options) {
          state.indexes.push({ key: { ...key }, ...options });
          writes.indexes.push({ collection: name, key, options });
          return options.name;
        },
      };
    },
  };
  return { db, collections, writes };
}

function completeDb() {
  const f = makeDb(MODELS.map((model) => model.collection.collectionName));
  for (const model of MODELS) {
    const name = model.collection.collectionName;
    f.collections.get(name).indexes.push(...schemaIndexSpecs(model));
  }
  return f;
}

test('production execution requires explicit authorization and expected database', () => {
  assert.throws(() => parseArguments(['--execute']), /confirm-production/);
  assert.throws(() => parseArguments(['--execute', '--confirm-production']), /expect-database/);
  assert.throws(() => parseArguments([...EXEC_ARGS.slice(0, 2), '--expect-database=other']), /must be dvepo/);
  assert.deepEqual(parseArguments(EXEC_ARGS), { execute: true, confirmProduction: true, expectedDatabase: 'dvepo' });
  assert.deepEqual(inspectTarget(URI), { host: EXPECTED_HOST, database: 'dvepo' });
  assert.throws(() => inspectTarget('mongodb://localhost'), /include a database/);
});

test('plans both missing collections and all six required indexes', async () => {
  const { db } = makeDb();
  const plan = await inspect(db);
  assert.deepEqual(plan.missingCollections.sort(), ['affiliateattributionevents', 'affiliatereferralclicks']);
  assert.equal(plan.missingIndexes.length, 6);
  assert.equal(plan.indexesToCreate.length, 6);
  assert.deepEqual(plan.incompatibleIndexes, []);
});

test('plans each absent required index independently', async () => {
  for (const model of MODELS) for (const expected of schemaIndexSpecs(model)) {
    const { db, collections } = completeDb();
    const col = model.collection.collectionName;
    const indexes = collections.get(col).indexes;
    indexes.splice(indexes.findIndex((index) => index.name === expected.name), 1);
    const plan = await inspect(db);
    assert.deepEqual(plan.missingCollections, []);
    assert.equal(plan.missingIndexes.length, 1);
    assert.equal(plan.missingIndexes[0].collection, col);
    assert.equal(plan.missingIndexes[0].name, expected.name);
  }
});

test('uses compatible existing equivalent key/options without replacing indexes', async () => {
  const { db, collections, writes } = completeDb();
  const coll = collections.get(MODELS[0].collection.collectionName);
  coll.indexes[0] = { ...coll.indexes[0], name: 'equivalent_legacy_name' };
  await provision(db);
  assert.equal(writes.indexes.length, 0);
});

test('reports incompatible unique and TTL options and aborts writes', async () => {
  for (const [indexName, changed] of [
    ['uniq_referral_click_dedupe_token', { unique: false }],
    ['affiliate_click_ttl', { expireAfterSeconds: 60 }],
  ]) {
    const { db, collections, writes } = completeDb();
    const coll = collections.get(MODELS[0].collection.collectionName);
    const i = coll.indexes.findIndex((index) => index.name === indexName);
    coll.indexes[i] = { ...coll.indexes[i], ...changed };
    const plan = await inspect(db);
    assert.ok(plan.incompatibleIndexes.some((index) => index.name === indexName));
    await assert.rejects(provision(db), /Incompatible existing index/);
    assert.deepEqual(writes.collections, []);
    assert.deepEqual(writes.indexes, []);
  }
});

test('provisions only missing structures and is repeatable', async () => {
  const { db, writes } = makeDb();
  const first = await provision(db);
  assert.equal(first.createdCollections.length, 2);
  assert.equal(first.createdIndexes.length, 6);
  const second = await provision(db);
  assert.deepEqual(second.createdCollections, []);
  assert.deepEqual(second.createdIndexes, []);
  assert.equal(writes.indexes.length, 6);
});

test('dry run connects and inspects but performs no writes and hides credentials', async () => {
  const { db, writes } = makeDb();
  const logs = [];
  const connection = {
    connection: { db },
    async connect() {}, async disconnect() {},
  };
  const result = await main({ argv: [], env: { MONGO_URI: URI, NODE_ENV: 'development' }, connection, logger: { log: (s) => logs.push(s) } });
  assert.equal(result.dryRun, true);
  assert.equal(result.missingCollections.length, 2);
  assert.deepEqual(writes.collections, []);
  assert.deepEqual(writes.indexes, []);
  assert.ok(logs.join('\n').includes(EXPECTED_HOST));
  assert.ok(!logs.join('\n').includes('secret'));
});

test('execution safeguards run before connecting and actual database is verified', async () => {
  let connects = 0;
  const connection = { async connect() { connects += 1; } };
  await assert.rejects(main({ argv: EXEC_ARGS, env: { MONGO_URI: URI, NODE_ENV: 'development' }, connection, logger: { log() {} } }), /NODE_ENV=production/);
  assert.equal(connects, 0);
  await assert.rejects(main({ argv: EXEC_ARGS, env: { MONGO_URI: 'mongodb+srv://user:secret@other.example/dvepo', NODE_ENV: 'production' }, connection, logger: { log() {} } }), /Production writes require MongoDB host/);
  assert.equal(connects, 0);
  await assert.rejects(main({ argv: EXEC_ARGS, env: { MONGO_URI: 'mongodb://localhost/wrong', NODE_ENV: 'production' }, connection, logger: { log() {} } }), /differs from --expect-database/);
  assert.equal(connects, 0);
  const wrongDb = makeDb(); wrongDb.db.databaseName = 'wrong';
  const wrongConnection = { connection: { db: wrongDb.db }, async connect() {}, async disconnect() {} };
  await assert.rejects(main({ argv: EXEC_ARGS, env: { MONGO_URI: URI, NODE_ENV: 'production' }, connection: wrongConnection, logger: { log() {} } }), /differs from the configured target/);
});
