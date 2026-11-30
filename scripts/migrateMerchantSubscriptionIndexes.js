'use strict';

// Guarded production migration for the four schema-defined subscription indexes.
require('dotenv').config();
const { isDeepStrictEqual } = require('node:util');
const mongoose = require('mongoose');
const MerchantSubscription = require('../models/MerchantSubscription');
const SubscriptionPayment = require('../models/SubscriptionPayment');

const EXPECTED_DATABASE = 'dvepo';
const EXPECTED_HOST = 'dveop1.tjde1wn.mongodb.net';
const MODELS = [MerchantSubscription, SubscriptionPayment];
const IGNORED_INDEX_METADATA = new Set(['v', 'ns', 'background']);
class MigrationError extends Error {}

function parseArguments(argv = []) {
  const options = { execute: false, confirmProduction: false, expectedHost: null };
  for (const arg of argv) {
    if (arg === '--execute') options.execute = true;
    else if (arg === '--confirm-production') options.confirmProduction = true;
    else if (arg.startsWith('--expect-host=')) options.expectedHost = arg.slice('--expect-host='.length).trim().toLowerCase();
    else throw new MigrationError(`Unknown argument: ${arg}`);
  }
  if (options.expectedHost && options.expectedHost !== EXPECTED_HOST) {
    throw new MigrationError(`--expect-host must be ${EXPECTED_HOST}.`);
  }
  if (options.execute && (!options.confirmProduction || options.expectedHost !== EXPECTED_HOST)) {
    throw new MigrationError('Execution requires --execute, --confirm-production, and --expect-host=dveop1.tjde1wn.mongodb.net.');
  }
  return options;
}

function inspectTarget(uri, nodeEnv) {
  if (nodeEnv !== 'production') throw new MigrationError('NODE_ENV=production is required.');
  if (!uri) throw new MigrationError('MONGO_URI is required.');
  let parsed;
  try { parsed = new URL(uri); } catch { throw new MigrationError('MONGO_URI is not a valid MongoDB URI.'); }
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) throw new MigrationError('MONGO_URI must use MongoDB protocol.');
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (database !== EXPECTED_DATABASE) throw new MigrationError(`MongoDB URI database must be exactly ${EXPECTED_DATABASE}.`);
  const host = parsed.hostname.toLowerCase();
  if (host !== EXPECTED_HOST) throw new MigrationError(`MongoDB URI hostname must be exactly ${EXPECTED_HOST}.`);
  return { host, database };
}

function schemaIndexSpecs(model) {
  return model.schema.indexes().map(([key, options]) => {
    const { background, ...declared } = options;
    return { key, ...declared };
  });
}
function sameKey(a, b) { return isDeepStrictEqual(Object.entries(a || {}), Object.entries(b || {})); }
function optionsOf(index) {
  return Object.fromEntries(Object.entries(index || {}).filter(([k]) => !['key', 'name', ...IGNORED_INDEX_METADATA].includes(k)));
}
function matchesIndex(actual, expected) {
  return actual?.name === expected.name && sameKey(actual.key, expected.key) &&
    isDeepStrictEqual(optionsOf(actual), optionsOf(expected));
}
function duplicatePipeline(expected) {
  const keys = Object.keys(expected.key);
  const pipeline = [];
  if (expected.partialFilterExpression) pipeline.push({ $match: expected.partialFilterExpression });
  pipeline.push({ $group: { _id: Object.fromEntries(keys.map((key) => [key, `$${key}`])), count: { $sum: 1 } } });
  pipeline.push({ $match: { count: { $gt: 1 } } }, { $limit: 1 });
  return pipeline;
}

async function ensureCollection(db, model) {
  const name = model.collection.collectionName;
  const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
  if (!exists) await db.createCollection(name);
  return exists;
}

async function provision(db, models = MODELS) {
  const states = [];
  // Inspect every existing index and preflight all unique constraints before writes.
  for (const model of models) {
    const name = model.collection.collectionName;
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    const collection = exists ? db.collection(name) : null;
    const indexes = exists ? await collection.listIndexes().toArray() : [];
    const specs = schemaIndexSpecs(model);
    for (const expected of specs) {
      const sameName = indexes.find((item) => item.name === expected.name);
      const sameKeyIndex = indexes.find((item) => sameKey(item.key, expected.key));
      if (sameName && !matchesIndex(sameName, expected)) throw new MigrationError(`Existing index ${expected.name} has a conflicting definition; no changes were made.`);
      if (sameKeyIndex && !matchesIndex(sameKeyIndex, expected)) throw new MigrationError(`An index already uses the key for ${expected.name} with different options; no changes were made.`);
      if (expected.unique && exists && !indexes.some((item) => matchesIndex(item, expected))) {
        const duplicates = await collection.aggregate(duplicatePipeline(expected)).toArray();
        if (duplicates.length) throw new MigrationError(`Duplicate values prevent unique index ${expected.name}; no indexes were created.`);
      }
    }
    states.push({ model, name, exists, indexes, specs });
  }
  const createdCollections = [];
  for (const state of states) if (!state.exists) {
    await db.createCollection(state.name);
    state.exists = true;
    createdCollections.push(state.name);
  }
  const createdIndexes = [];
  for (const state of states) {
    const collection = db.collection(state.name);
    for (const expected of state.specs) {
      if (state.indexes.some((item) => matchesIndex(item, expected))) continue;
      const { key, ...options } = expected;
      await collection.createIndex(key, options);
      createdIndexes.push(expected.name);
    }
  }
  for (const state of states) {
    const actual = await db.collection(state.name).listIndexes().toArray();
    const missing = state.specs.filter((expected) => !actual.some((item) => matchesIndex(item, expected)));
    if (missing.length) throw new MigrationError(`Index verification failed for ${state.name}: ${missing.map((item) => item.name).join(', ')}.`);
  }
  return { createdCollections, createdIndexes, verified: true };
}

async function main({ argv = process.argv.slice(2), env = process.env, connection = mongoose, logger = console, models = MODELS } = {}) {
  const options = parseArguments(argv);
  const target = inspectTarget(env.MONGO_URI, env.NODE_ENV);
  if (!options.execute) {
    logger.log(`Dry run: validated production target ${target.database} on ${target.host}; no database connection or writes performed.`);
    return { dryRun: true, target, indexes: models.flatMap(schemaIndexSpecs) };
  }
  try {
    await connection.connect(env.MONGO_URI, { autoIndex: false });
    const db = connection.connection.db;
    if (db?.databaseName !== EXPECTED_DATABASE) throw new MigrationError(`Connected database must be exactly ${EXPECTED_DATABASE}; refusing to write.`);
    const result = await provision(db, models);
    logger.log(`Verified four required indexes; created ${result.createdCollections.length} collection(s) and ${result.createdIndexes.length} index(es).`);
    return result;
  } finally {
    await connection.disconnect();
  }
}

if (require.main === module) main().catch((error) => {
  process.stderr.write(`Merchant subscription index migration failed: ${error.message || error.name || 'Error'}\n`);
  process.exitCode = 1;
});

module.exports = { EXPECTED_DATABASE, EXPECTED_HOST, MigrationError, parseArguments, inspectTarget, schemaIndexSpecs, matchesIndex, duplicatePipeline, ensureCollection, provision, main };
