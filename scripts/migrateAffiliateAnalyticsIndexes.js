'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const { hasEquivalentIndexDefinition, hasSameIndexKey } = require('../utils/referralIndexDefinition');

const EXPECTED_DATABASE = 'dvepo';
const EXPECTED_HOST = 'dveop1.tjde1wn.mongodb.net';
const MODELS = [
  require('../models/AffiliateReferralClick'),
  require('../models/AffiliateAttributionEvent'),
];
class MigrationError extends Error {}

function parseArguments(argv = []) {
  const options = { execute: false, confirmProduction: false, expectedDatabase: null };
  for (const arg of argv) {
    if (arg === '--execute') options.execute = true;
    else if (arg === '--dry-run') options.execute = false;
    else if (arg === '--confirm-production') options.confirmProduction = true;
    else if (arg.startsWith('--expect-database=')) options.expectedDatabase = arg.slice('--expect-database='.length).trim();
    else throw new MigrationError(`Unknown argument: ${arg}`);
  }
  if (options.execute && (!options.confirmProduction || !options.expectedDatabase)) {
    throw new MigrationError('Production execution requires --execute, --confirm-production, and --expect-database=<database>.');
  }
  if (options.expectedDatabase && options.expectedDatabase !== EXPECTED_DATABASE) {
    throw new MigrationError(`--expect-database must be ${EXPECTED_DATABASE}.`);
  }
  return options;
}

function inspectTarget(uri) {
  if (!uri) throw new MigrationError('MONGO_URI is required.');
  let parsed;
  try { parsed = new URL(uri); } catch { throw new MigrationError('MONGO_URI is not a valid MongoDB URI.'); }
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) throw new MigrationError('MONGO_URI must use MongoDB protocol.');
  const host = parsed.hostname.toLowerCase();
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!database) throw new MigrationError('MONGO_URI must include a database name.');
  return { host, database };
}

function schemaIndexSpecs(model) {
  return model.schema.indexes().map(([key, options]) => {
    const { background, ...declared } = options;
    return { key, ...declared };
  });
}

function indexConflicts(indexes, specs, collectionName) {
  const conflicts = [];
  for (const expected of specs) {
    const named = indexes.find((index) => index.name === expected.name);
    const keyed = indexes.find((index) => hasSameIndexKey(index, expected.key));
    const conflict = (named && !hasEquivalentIndexDefinition(named, expected)) ||
      (keyed && !hasEquivalentIndexDefinition(keyed, expected));
    if (conflict) conflicts.push({ collection: collectionName, name: expected.name, expected });
  }
  return conflicts;
}

async function inspect(db, models = MODELS) {
  const collections = [];
  const incompatibleIndexes = [];
  for (const model of models) {
    const collectionName = model.collection.collectionName;
    const exists = await db.listCollections({ name: collectionName }, { nameOnly: true }).hasNext();
    const indexes = exists ? await db.collection(collectionName).listIndexes().toArray() : [];
    const specs = schemaIndexSpecs(model);
    incompatibleIndexes.push(...indexConflicts(indexes, specs, collectionName));
    collections.push({ collectionName, exists, indexes, missingIndexes: specs.filter((spec) => !indexes.some((index) => hasEquivalentIndexDefinition(index, spec))) });
  }
  return {
    missingCollections: collections.filter((state) => !state.exists).map((state) => state.collectionName),
    missingIndexes: collections.flatMap((state) => state.missingIndexes.map((index) => ({ collection: state.collectionName, name: index.name }))),
    indexesToCreate: collections.flatMap((state) => state.missingIndexes.map((index) => ({ collection: state.collectionName, ...index }))),
    incompatibleIndexes,
    collections,
  };
}

async function provision(db, models = MODELS) {
  const plan = await inspect(db, models);
  if (plan.incompatibleIndexes.length) {
    const details = plan.incompatibleIndexes.map(({ collection, name }) => `${collection}.${name}`).join(', ');
    throw new MigrationError(`Incompatible existing index definition(s): ${details}. No writes were made.`);
  }
  // Preflight all duplicate keys before creating either collections or indexes.
  for (const state of plan.collections) {
    if (!state.exists) continue;
    const uniqueMissing = state.missingIndexes.filter((index) => index.unique);
    for (const index of uniqueMissing) {
      const fields = Object.keys(index.key);
      const duplicates = await db.collection(state.collectionName).aggregate([
        { $group: { _id: Object.fromEntries(fields.map((field) => [field, `$${field}`])), count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } }, { $limit: 1 },
      ]).toArray();
      if (duplicates.length) throw new MigrationError(`Duplicate values prevent unique index ${index.name} on ${state.collectionName}; no writes were made.`);
    }
  }
  const createdCollections = [];
  for (const name of plan.missingCollections) {
    await db.createCollection(name);
    createdCollections.push(name);
  }
  const createdIndexes = [];
  for (const item of plan.indexesToCreate) {
    const collection = db.collection(item.collection);
    const { collection: ignored, key, ...options } = item;
    await collection.createIndex(key, options);
    createdIndexes.push({ collection: item.collection, name: item.name });
  }
  const verified = await inspect(db, models);
  if (verified.missingCollections.length || verified.missingIndexes.length || verified.incompatibleIndexes.length) {
    throw new MigrationError('Final index verification failed after provisioning.');
  }
  return { createdCollections, createdIndexes, verified: true };
}

async function main({ argv = process.argv.slice(2), env = process.env, connection = mongoose, logger = console, models = MODELS } = {}) {
  const options = parseArguments(argv);
  const target = inspectTarget(env.MONGO_URI);
  logger.log(`MongoDB target: ${target.host}/${target.database}`);
  if (options.execute && env.NODE_ENV !== 'production') throw new MigrationError('Writes require NODE_ENV=production.');
  if (options.execute && target.database !== options.expectedDatabase) throw new MigrationError('MongoDB target database differs from --expect-database; refusing to write.');
  if (options.execute && target.host !== EXPECTED_HOST) throw new MigrationError(`Production writes require MongoDB host ${EXPECTED_HOST}; refusing to write.`);
  let connected = false;
  try {
    await connection.connect(env.MONGO_URI, { autoIndex: false, autoCreate: false });
    connected = true;
    const db = connection.connection.db;
    if (!db?.databaseName || db.databaseName !== target.database) throw new MigrationError('Connected MongoDB database differs from the configured target; refusing to continue.');
    if (options.execute && db.databaseName !== options.expectedDatabase) throw new MigrationError('Connected MongoDB database differs from --expect-database; refusing to write.');
    if (!options.execute) {
      const plan = await inspect(db, models);
      logger.log(JSON.stringify({ dryRun: true, missingCollections: plan.missingCollections, missingIndexes: plan.missingIndexes, indexesToCreate: plan.indexesToCreate, incompatibleIndexes: plan.incompatibleIndexes }, null, 2));
      return { dryRun: true, target, ...plan };
    }
    const result = await provision(db, models);
    logger.log(`Affiliate analytics collections and indexes verified; created ${result.createdCollections.length} collection(s) and ${result.createdIndexes.length} index(es).`);
    return result;
  } finally {
    if (connected) await connection.disconnect();
  }
}

if (require.main === module) main().catch((error) => {
  if (error instanceof MigrationError) console.error(`Affiliate analytics index migration failed: ${error.message}`);
  else console.error(`Affiliate analytics index migration failed (${error?.name || 'Error'}); database error details were withheld.`);
  process.exitCode = 1;
});

module.exports = { EXPECTED_DATABASE, EXPECTED_HOST, MODELS, MigrationError, parseArguments, inspectTarget, schemaIndexSpecs, indexConflicts, inspect, provision, main };
