'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const { CONVERSATION_INDEXES, MESSAGE_INDEXES } = require('../utils/messagingIndexReadiness');
const {
  EXPECTED_DATABASE,
  parseArguments,
  inspectTarget,
  schemaIndexSpecs,
  provisionMessagingIndexes,
  main,
} = require('../scripts/migrateMessagingIndexes');

const HOST = 'cluster.example.mongodb.net';
const URI = `mongodb+srv://user:password@${HOST}/dvepo`;
const ARGS = ['--execute', '--confirm-production', '--confirm-maintenance', '--confirm-no-restore-needed', `--expect-host=${HOST}`];

function makeDb({ existing = [], duplicateGroups = {}, messageCount = 0 } = {}) {
  const collections = new Map();
  const state = { createdCollections: [], createdIndexes: [] };
  for (const name of existing) collections.set(name, { indexes: [], documents: [] });

  const getCollectionState = (name) => collections.get(name);
  const collectionApi = (name) => ({
    listIndexes() {
      return { async toArray() { return [...getCollectionState(name).indexes]; } };
    },
    aggregate(pipeline) {
      const group = pipeline.find((stage) => stage.$group)?.$group;
      const groupedFields = Object.keys(group?._id || {}).join(',');
      let count = 0;
      if (name === 'conversations' && groupedFields === 'customerId,merchantId') count = duplicateGroups.merchant || 0;
      if (name === 'conversations' && groupedFields === 'customerId,affiliateId') count = duplicateGroups.affiliate || 0;
      if (name === 'messages' && groupedFields === 'conversationId,senderType,senderId,clientMessageId') count = duplicateGroups.message || 0;
      return { async toArray() { return count ? [{ groups: count }] : []; } };
    },
    async countDocuments() { return messageCount; },
    async createIndex(key, options) {
      const index = { key, ...options };
      getCollectionState(name).indexes.push(index);
      state.createdIndexes.push({ collection: name, index });
      return options.name;
    },
  });

  const db = {
    databaseName: 'dvepo',
    listCollections({ name }) {
      return { async hasNext() { return collections.has(name); } };
    },
    collection(name) { return collectionApi(name); },
    async createCollection(name) {
      collections.set(name, { indexes: [], documents: [] });
      state.createdCollections.push(name);
      return collectionApi(name);
    },
  };
  return { db, state, collections };
}

function makeModels() { return [Conversation, Message]; }

test('production invocation requires explicit execution, host, and maintenance confirmations', () => {
  assert.throws(() => parseArguments([]), /--execute/);
  assert.throws(() => parseArguments(['--execute', '--confirm-production', '--confirm-maintenance', '--confirm-no-restore-needed']), /--expect-host/);
  assert.deepEqual(parseArguments(ARGS), {
    execute: true,
    confirmProduction: true,
    confirmMaintenance: true,
    confirmNoRestoreNeeded: true,
    expectedHost: HOST,
  });
});

test('model schema index definitions match readiness requirements exactly', () => {
  assert.deepEqual(schemaIndexSpecs(Conversation), CONVERSATION_INDEXES);
  assert.deepEqual(schemaIndexSpecs(Message), MESSAGE_INDEXES);
});

test('target inspection rejects missing or incorrect database, local host, wrong host, and non-production mode', () => {
  const options = parseArguments(ARGS);
  assert.throws(() => inspectTarget('', options, 'production'), /MONGO_URI is not configured/);
  assert.throws(() => inspectTarget(`mongodb://localhost:27017/${EXPECTED_DATABASE}`, { ...options, expectedHost: 'localhost' }, 'production'), /local MongoDB/);
  assert.throws(() => inspectTarget(`mongodb+srv://u:p@${HOST}/other`, options, 'production'), /database must be dvepo/);
  assert.throws(() => inspectTarget(URI, { ...options, expectedHost: 'wrong.example' }, 'production'), /does not match/);
  assert.throws(() => inspectTarget(URI, options, 'development'), /NODE_ENV=production/);
  assert.deepEqual(inspectTarget(URI, options, 'production'), { host: HOST, database: 'dvepo' });
});

test('creates only missing collections and all eight schema indexes with exact partial filters', async () => {
  const { db, state } = makeDb();
  const result = await provisionMessagingIndexes(db, makeModels());
  assert.deepEqual(state.createdCollections.sort(), ['conversations', 'messages']);
  assert.equal(state.createdIndexes.length, 8);
  assert.equal(result.verified, true);
  assert.deepEqual(state.createdIndexes.find(({ index }) => index.name === 'uniq_customer_merchant_conversation_v2').index.partialFilterExpression,
    { merchantId: { $type: 'objectId' } });
  assert.deepEqual(state.createdIndexes.find(({ index }) => index.name === 'uniq_customer_affiliate_conversation').index.partialFilterExpression,
    { affiliateId: { $type: 'objectId' } });
  assert.deepEqual(state.createdIndexes.find(({ index }) => index.name === 'uniq_sender_client_message').index.partialFilterExpression,
    { clientMessageId: { $type: 'string' } });
  assert.equal(schemaIndexSpecs(Conversation).length + schemaIndexSpecs(Message).length, 8);
});

test('preserves existing collections, documents, and indexes while adding missing indexes', async () => {
  const { db, state, collections } = makeDb({ existing: ['conversations', 'messages'] });
  collections.get('conversations').documents.push({ _id: 'keep-conversation' });
  collections.get('messages').documents.push({ _id: 'keep-message' });
  const preexisting = { name: 'operator_index', key: { createdAt: 1 } };
  collections.get('messages').indexes.push(preexisting);
  const result = await provisionMessagingIndexes(db, makeModels());
  assert.deepEqual(state.createdCollections, []);
  assert.equal(collections.get('conversations').documents[0]._id, 'keep-conversation');
  assert.equal(collections.get('messages').documents[0]._id, 'keep-message');
  assert.ok(collections.get('messages').indexes.includes(preexisting));
  assert.equal(result.createdIndexes.length, 8);
});

test('accepts already provisioned exact indexes without replacing them', async () => {
  const { db, state, collections } = makeDb({ existing: ['conversations', 'messages'] });
  for (const model of makeModels()) {
    for (const expected of schemaIndexSpecs(model)) {
      collections.get(model.collection.collectionName).indexes.push(expected);
    }
  }
  const result = await provisionMessagingIndexes(db, makeModels());
  assert.deepEqual(state.createdCollections, []);
  assert.deepEqual(state.createdIndexes, []);
  assert.equal(result.verified, true);
});

test('legacy full unique Customer-Merchant index aborts before any provisioning', async () => {
  const { db, state, collections } = makeDb({ existing: ['conversations', 'messages'] });
  collections.get('conversations').indexes.push({
    name: 'uniq_customer_merchant_conversation',
    key: { customerId: 1, merchantId: 1 },
    unique: true,
  });
  await assert.rejects(provisionMessagingIndexes(db, makeModels()), /Legacy full unique Customer-Merchant/);
  assert.deepEqual(state.createdCollections, []);
  assert.deepEqual(state.createdIndexes, []);
});

test('conflicting same-name or same-key index aborts before creating collections', async () => {
  for (const index of [
    { name: 'uniq_customer_merchant_conversation_v2', key: { customerId: 1, merchantId: 1 }, unique: false },
    { name: 'other_name', key: { customerId: 1, merchantId: 1 }, unique: true, partialFilterExpression: { merchantId: { $type: 'objectId' } } },
  ]) {
    const { db, state, collections } = makeDb({ existing: ['conversations'] });
    collections.get('conversations').indexes.push(index);
    await assert.rejects(provisionMessagingIndexes(db, makeModels()), /conflicting definition|different name or options/);
    assert.deepEqual(state.createdCollections, []);
    assert.deepEqual(state.createdIndexes, []);
  }
});

test('duplicate customer-merchant, customer-affiliate, or message idempotency groups abort before writes', async () => {
  for (const duplicateGroups of [{ merchant: 2 }, { affiliate: 1 }, { message: 3 }]) {
    const { db, state } = makeDb({ existing: ['conversations', 'messages'], duplicateGroups });
    await assert.rejects(provisionMessagingIndexes(db, makeModels()), /duplicate key group/);
    assert.deepEqual(state.createdCollections, []);
    assert.deepEqual(state.createdIndexes, []);
  }
});

test('does not create an empty conversations collection when messages contain possible history', async () => {
  const { db, state } = makeDb({ existing: ['messages'], messageCount: 1 });
  await assert.rejects(provisionMessagingIndexes(db, makeModels()), /possible historical conversation restoration/);
  assert.deepEqual(state.createdCollections, []);
  assert.deepEqual(state.createdIndexes, []);
});

test('main rejects wrong connected database and always disconnects after connection success or failure', async () => {
  let disconnected = 0;
  const wrongDb = {
    connection: { db: { databaseName: 'not-dvepo' } },
    async connect() {},
    async disconnect() { disconnected += 1; },
  };
  await assert.rejects(main({ argv: ARGS, env: { MONGO_URI: URI, NODE_ENV: 'production' }, mongooseConnection: wrongDb, logger: { log() {} } }), /Connected MongoDB database is not dvepo/);
  assert.equal(disconnected, 1);

  const failedConnect = {
    connection: { db: null },
    async connect() { throw new Error('connection failed'); },
    async disconnect() { disconnected += 1; },
  };
  await assert.rejects(main({ argv: ARGS, env: { MONGO_URI: URI, NODE_ENV: 'production' }, mongooseConnection: failedConnect, logger: { log() {} } }), /connection failed/);
  assert.equal(disconnected, 2);

  const { db } = makeDb();
  const successfulConnection = {
    connection: { db: null },
    async connect() { this.connection.db = db; },
    async disconnect() { disconnected += 1; },
  };
  const result = await main({
    argv: ARGS,
    env: { MONGO_URI: URI, NODE_ENV: 'production' },
    mongooseConnection: successfulConnection,
    logger: { log() {} },
  });
  assert.equal(result.verified, true);
  assert.equal(disconnected, 3);
});
