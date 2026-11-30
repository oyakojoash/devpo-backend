'use strict';

const { isDeepStrictEqual } = require('node:util');
const mongoose = require('mongoose');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');

const EXPECTED_DATABASE = 'dvepo';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const MODELS = [Conversation, Message];
const IGNORED_INDEX_METADATA = new Set(['v', 'ns', 'background']);

class SafeProvisioningError extends Error {}

function parseArguments(argv) {
  const options = {
    execute: false,
    confirmProduction: false,
    confirmMaintenance: false,
    confirmNoRestoreNeeded: false,
    expectedHost: null,
  };
  for (const arg of argv) {
    if (arg === '--execute') options.execute = true;
    else if (arg === '--confirm-production') options.confirmProduction = true;
    else if (arg === '--confirm-maintenance') options.confirmMaintenance = true;
    else if (arg === '--confirm-no-restore-needed') options.confirmNoRestoreNeeded = true;
    else if (arg.startsWith('--expect-host=')) options.expectedHost = arg.slice('--expect-host='.length).trim().toLowerCase();
    else throw new SafeProvisioningError(`Unknown argument: ${arg}`);
  }
  if (!options.execute || !options.confirmProduction || !options.confirmMaintenance || !options.confirmNoRestoreNeeded) {
    throw new SafeProvisioningError('Execution requires --execute, --confirm-production, --confirm-maintenance, and --confirm-no-restore-needed.');
  }
  if (!options.expectedHost) throw new SafeProvisioningError('--expect-host is required; use the confirmed production MongoDB hostname.');
  return options;
}

function inspectTarget(uri, options, nodeEnv) {
  if (!uri) throw new SafeProvisioningError('MONGO_URI is not configured.');
  let parsed;
  try { parsed = new URL(uri); } catch { throw new SafeProvisioningError('MONGO_URI is not a valid MongoDB URL.'); }
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) {
    throw new SafeProvisioningError('MONGO_URI must use mongodb:// or mongodb+srv://.');
  }
  const host = parsed.hostname.toLowerCase();
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!database) throw new SafeProvisioningError('MONGO_URI does not specify a database name.');
  if (database !== EXPECTED_DATABASE) throw new SafeProvisioningError(`MongoDB database must be ${EXPECTED_DATABASE}.`);
  if (LOCAL_HOSTS.has(host)) throw new SafeProvisioningError('Messaging production provisioning refuses local MongoDB hosts.');
  if (host !== options.expectedHost) throw new SafeProvisioningError('MongoDB hostname does not match --expect-host. Refusing to continue.');
  if (nodeEnv !== 'production') throw new SafeProvisioningError('Execution requires NODE_ENV=production.');
  return { host, database };
}

function schemaIndexSpecs(model) {
  return model.schema.indexes().map(([key, options]) => {
    // Mongoose adds background:true to schema metadata; readiness treats it as server metadata.
    const { background, ...declaredOptions } = options;
    return { key, ...declaredOptions };
  });
}

function comparableIndexOptions(index) {
  return Object.fromEntries(Object.entries(index || {}).filter(([key]) => (
    key !== 'name' && key !== 'key' && !IGNORED_INDEX_METADATA.has(key)
  )));
}

function sameKey(left, right) {
  return isDeepStrictEqual(Object.entries(left || {}), Object.entries(right || {}));
}

function matchesIndex(actual, expected) {
  return actual?.name === expected.name && sameKey(actual.key, expected.key) &&
    isDeepStrictEqual(comparableIndexOptions(actual), comparableIndexOptions(expected));
}

function isLegacyFullUniqueCustomerMerchantIndex(index) {
  return Boolean(index?.unique) && sameKey(index.key, { customerId: 1, merchantId: 1 }) &&
    !Object.hasOwn(index, 'partialFilterExpression');
}

function duplicateCheckPipelines(modelName) {
  if (modelName === 'Conversation') {
    return [
      {
        indexName: 'uniq_customer_merchant_conversation_v2',
        pipeline: [
          { $match: { $expr: { $eq: [{ $type: '$merchantId' }, 'objectId'] } } },
          { $group: { _id: { customerId: '$customerId', merchantId: '$merchantId' }, count: { $sum: 1 } } },
        ],
      },
      {
        indexName: 'uniq_customer_affiliate_conversation',
        pipeline: [
          { $match: { $expr: { $eq: [{ $type: '$affiliateId' }, 'objectId'] } } },
          { $group: { _id: { customerId: '$customerId', affiliateId: '$affiliateId' }, count: { $sum: 1 } } },
        ],
      },
    ];
  }
  return [{
    indexName: 'uniq_sender_client_message',
    pipeline: [
      { $match: { $expr: { $eq: [{ $type: '$clientMessageId' }, 'string'] } } },
      { $group: {
        _id: {
          conversationId: '$conversationId',
          senderType: '$senderType',
          senderId: '$senderId',
          clientMessageId: '$clientMessageId',
        },
        count: { $sum: 1 },
      } },
    ],
  }];
}

async function countDuplicateGroups(collection, pipeline) {
  const rows = await collection.aggregate([
    ...pipeline,
    { $match: { count: { $gt: 1 } } },
    { $count: 'groups' },
  ]).toArray();
  return rows[0]?.groups || 0;
}

async function inspectExistingCollection(db, model) {
  const collectionName = model.collection.collectionName;
  const exists = await db.listCollections({ name: collectionName }, { nameOnly: true }).hasNext();
  if (!exists) return { model, collectionName, exists, indexes: [] };

  const collection = db.collection(collectionName);
  const indexes = await collection.listIndexes().toArray();
  if (model.modelName === 'Conversation' && indexes.some(isLegacyFullUniqueCustomerMerchantIndex)) {
    throw new SafeProvisioningError('Legacy full unique Customer-Merchant index detected on conversations. Stop and follow the documented maintenance-window index replacement procedure; no provisioning was performed.');
  }

  for (const expected of schemaIndexSpecs(model)) {
    const sameName = indexes.find((index) => index.name === expected.name);
    if (sameName && !matchesIndex(sameName, expected)) {
      throw new SafeProvisioningError(`Index ${expected.name} on ${collectionName} has a conflicting definition; manual review is required. No indexes were changed.`);
    }
    const conflictingKeyIndex = indexes.find((index) => sameKey(index.key, expected.key) && !matchesIndex(index, expected));
    if (conflictingKeyIndex) {
      throw new SafeProvisioningError(`An existing index on ${collectionName} uses the key for ${expected.name} with a different name or options; manual review is required. No indexes were changed.`);
    }
  }

  for (const check of duplicateCheckPipelines(model.modelName)) {
    const groups = await countDuplicateGroups(collection, check.pipeline);
    if (groups) {
      throw new SafeProvisioningError(`Preflight found ${groups} duplicate key group(s) in ${collectionName} for ${check.indexName}. Review the data before provisioning; no indexes were changed.`);
    }
  }
  return { model, collectionName, exists, indexes };
}

async function provisionMessagingIndexes(db, models = MODELS) {
  // Preflight every existing collection before any collection or index is created.
  const states = [];
  for (const model of models) states.push(await inspectExistingCollection(db, model));

  // Messages without their conversation collection indicate that history may need restoration.
  const conversationState = states.find((state) => state.model.modelName === 'Conversation');
  const messageState = states.find((state) => state.model.modelName === 'Message');
  if (!conversationState.exists && messageState.exists) {
    const messageCount = await db.collection(messageState.collectionName).countDocuments({});
    if (messageCount > 0) {
      throw new SafeProvisioningError('messages contains records while conversations is missing. Resolve possible historical conversation restoration before provisioning; no collections or indexes were created.');
    }
  }

  const createdCollections = [];
  for (const state of states) {
    if (!state.exists) {
      await db.createCollection(state.collectionName);
      state.exists = true;
      createdCollections.push(state.collectionName);
    }
  }

  const createdIndexes = [];
  for (const state of states) {
    const collection = db.collection(state.collectionName);
    for (const expected of schemaIndexSpecs(state.model)) {
      if (state.indexes.some((index) => matchesIndex(index, expected))) continue;
      await collection.createIndex(expected.key, Object.fromEntries(
        Object.entries(expected).filter(([key]) => key !== 'key'),
      ));
      createdIndexes.push({ collection: state.collectionName, name: expected.name });
    }
  }

  for (const state of states) {
    const indexes = await db.collection(state.collectionName).listIndexes().toArray();
    const missing = schemaIndexSpecs(state.model).filter((expected) => !indexes.some((index) => matchesIndex(index, expected)));
    if (missing.length) throw new SafeProvisioningError(`Final verification failed for ${state.collectionName}: ${missing.map((index) => index.name).join(', ')}.`);
  }
  return { createdCollections, createdIndexes, verified: true };
}

async function main({ argv = process.argv.slice(2), env = process.env, mongooseConnection = mongoose, logger = console, models = MODELS } = {}) {
  const options = parseArguments(argv);
  const target = inspectTarget(env.MONGO_URI, options, env.NODE_ENV);
  logger.log(`Messaging provisioning target confirmed: ${target.database} on ${target.host}`);
  try {
    await mongooseConnection.connect(env.MONGO_URI, { autoIndex: false });
    const connectedDatabase = mongooseConnection.connection.db?.databaseName;
    if (connectedDatabase !== EXPECTED_DATABASE) {
      throw new SafeProvisioningError(`Connected MongoDB database is not ${EXPECTED_DATABASE}; refusing to provision.`);
    }
    const result = await provisionMessagingIndexes(mongooseConnection.connection.db, models);
    logger.log(`Messaging collections and indexes verified. Created ${result.createdCollections.length} collection(s) and ${result.createdIndexes.length} index(es).`);
    return result;
  } finally {
    await mongooseConnection.disconnect();
  }
}

if (require.main === module) {
  require('dotenv').config();
  main().catch((error) => {
    if (error instanceof SafeProvisioningError) {
      console.error(`Messaging index provisioning failed: ${error.message}`);
    } else {
      console.error(`Messaging index provisioning failed (${error?.name || 'Error'}); database error details were withheld.`);
    }
    process.exitCode = 1;
  });
}

module.exports = {
  EXPECTED_DATABASE,
  SafeProvisioningError,
  MODELS,
  parseArguments,
  inspectTarget,
  schemaIndexSpecs,
  matchesIndex,
  isLegacyFullUniqueCustomerMerchantIndex,
  duplicateCheckPipelines,
  inspectExistingCollection,
  provisionMessagingIndexes,
  main,
};
