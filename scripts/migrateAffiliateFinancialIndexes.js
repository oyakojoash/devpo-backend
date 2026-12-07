'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const { REQUIRED_INDEXES } = require('../utils/financialIndexReadiness');
const { hasEquivalentIndexDefinition, hasSameIndexKey } = require('../utils/referralIndexDefinition');

const EXPECTED_DATABASE = 'dvepo';
const EXPECTED_HOST = 'dveop1.tjde1wn.mongodb.net';
const MODELS = [
  require('../models/AffiliateAttribution'),
  require('../models/AffiliateEarning'),
  require('../models/AffiliatePayout'),
  require('../models/AffiliateFinancialAccount'),
  require('../models/OrderRefund'),
];

class MigrationError extends Error {}

function parseArguments(argv = []) {
  const options = { execute: false, confirmProduction: false, expectedHost: null };
  for (const arg of argv) {
    if (arg === '--execute') options.execute = true;
    else if (arg === '--confirm-production') options.confirmProduction = true;
    else if (arg.startsWith('--expect-host=')) options.expectedHost = arg.slice('--expect-host='.length).trim().toLowerCase();
    else throw new MigrationError(`Unknown argument: ${arg}`);
  }
  if (!options.expectedHost) throw new MigrationError('--expect-host=<Atlas hostname> is required.');
  if (options.expectedHost !== EXPECTED_HOST) throw new MigrationError(`--expect-host must be ${EXPECTED_HOST}.`);
  if (options.execute && !options.confirmProduction) throw new MigrationError('Execution requires --execute and --confirm-production.');
  return options;
}

function inspectTarget(uri, options, nodeEnv) {
  if (nodeEnv !== 'production') throw new MigrationError('NODE_ENV=production is required.');
  if (!uri) throw new MigrationError('MONGO_URI is required.');
  let parsed;
  try { parsed = new URL(uri); } catch { throw new MigrationError('MONGO_URI is not a valid MongoDB URI.'); }
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) throw new MigrationError('MONGO_URI must use MongoDB protocol.');
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (database !== EXPECTED_DATABASE) throw new MigrationError(`MongoDB URI database must be exactly ${EXPECTED_DATABASE}.`);
  const host = parsed.hostname.toLowerCase();
  if (!isProductionAtlasHostname(host)) throw new MigrationError('MONGO_URI must use the configured production MongoDB Atlas hostname.');
  if (host !== options.expectedHost) throw new MigrationError('MongoDB hostname does not match --expect-host; refusing to continue.');
  return { host, database };
}

function isProductionAtlasHostname(host) {
  // Use the known production cluster hostname used by the repository's guarded migrations.
  return typeof host === 'string' && host.toLowerCase() === EXPECTED_HOST;
}

function schemaIndexSpecs(model) {
  const declared = model.schema.indexes().map(([key, options]) => {
    const { background, ...declaredOptions } = options;
    return { key, ...declaredOptions };
  });
  const expected = REQUIRED_INDEXES[model.modelName];
  if (!expected || declared.length !== expected.length || expected.some((spec) => !declared.some((candidate) => hasEquivalentIndexDefinition(candidate, spec)))) {
    throw new MigrationError(`Model index definitions for ${model.modelName} do not match financial readiness requirements.`);
  }
  return expected;
}

function duplicatePipeline(expected) {
  const fields = Object.keys(expected.key);
  const pipeline = [];
  if (expected.partialFilterExpression) pipeline.push({ $match: expected.partialFilterExpression });
  pipeline.push(
    { $group: { _id: Object.fromEntries(fields.map((field) => [field, `$${field}`])), count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  );
  return pipeline;
}

function expectedBsonType(model, field) {
  const path = model.schema.path(field);
  if (!path || path.instance === 'Array' || path.instance === 'Mixed') {
    throw new MigrationError(`Cannot establish a scalar schema type for indexed field ${model.modelName}.${field}.`);
  }
  const types = { ObjectId: 'objectId', String: 'string', Number: 'number', Date: 'date', Boolean: 'bool', Buffer: 'binData' };
  const bsonType = types[path.instance];
  if (!bsonType) throw new MigrationError(`Unsupported indexed schema type for ${model.modelName}.${field}.`);
  return bsonType;
}

function malformedUniqueValuesPipeline(model, expected) {
  const conditions = Object.keys(expected.key).map((field) => {
    const fieldPath = `$${field}`;
    const isArray = { $isArray: fieldPath };
    // A partial payment reference may be null or another non-string value, but arrays
    // are rejected explicitly because $type:string can include string array elements.
    if (expected.partialFilterExpression && Object.hasOwn(expected.partialFilterExpression, field)) return isArray;
    return { $or: [isArray, { $ne: [{ $type: fieldPath }, expectedBsonType(model, field)] }] };
  });
  return [{ $match: { $expr: { $or: conditions } } }, { $limit: 1 }];
}

function inspectIndexes(indexes, specs, collectionName) {
  for (const expected of specs) {
    const sameName = indexes.find((index) => index.name === expected.name);
    if (sameName && !hasEquivalentIndexDefinition(sameName, expected)) {
      throw new MigrationError(`Index ${expected.name} on ${collectionName} conflicts with the required definition; no changes were made.`);
    }
    const sameKey = indexes.find((index) => hasSameIndexKey(index, expected.key));
    if (sameKey && !hasEquivalentIndexDefinition(sameKey, expected)) {
      throw new MigrationError(`An index on ${collectionName} uses the key for ${expected.name} with different options; no changes were made.`);
    }
  }
}

async function provision(db, models = MODELS) {
  const states = [];
  // Finish all conflict and duplicate checks before creating any collection or index.
  for (const model of models) {
    const collectionName = model.collection.collectionName;
    const exists = await db.listCollections({ name: collectionName }, { nameOnly: true }).hasNext();
    const collection = exists ? db.collection(collectionName) : null;
    const indexes = exists ? await collection.listIndexes().toArray() : [];
    const specs = schemaIndexSpecs(model);
    inspectIndexes(indexes, specs, collectionName);
    if (exists) for (const expected of specs) {
      if (!expected.unique) continue;
      const malformed = await collection.aggregate(malformedUniqueValuesPipeline(model, expected)).toArray();
      if (malformed.length) throw new MigrationError(`Malformed indexed field values prevent unique index ${expected.name} on ${collectionName}; no changes were made.`);
      if (indexes.some((index) => hasEquivalentIndexDefinition(index, expected))) continue;
      const duplicateGroups = await collection.aggregate(duplicatePipeline(expected)).toArray();
      if (duplicateGroups.length) throw new MigrationError(`Duplicate values prevent unique index ${expected.name} on ${collectionName}; no changes were made.`);
    }
    states.push({ collectionName, exists, indexes, specs });
  }

  const createdCollections = [];
  for (const state of states) if (!state.exists) {
    await db.createCollection(state.collectionName);
    state.exists = true;
    createdCollections.push(state.collectionName);
  }

  const createdIndexes = [];
  for (const state of states) {
    const collection = db.collection(state.collectionName);
    for (const expected of state.specs) {
      if (state.indexes.some((index) => hasEquivalentIndexDefinition(index, expected))) continue;
      const { key, ...options } = expected;
      await collection.createIndex(key, options);
      createdIndexes.push({ collection: state.collectionName, name: expected.name });
    }
  }

  for (const state of states) {
    const indexes = await db.collection(state.collectionName).listIndexes().toArray();
    const missing = state.specs.filter((expected) => !indexes.some((index) => hasEquivalentIndexDefinition(index, expected)));
    if (missing.length) throw new MigrationError(`Index verification failed for ${state.collectionName}: ${missing.map((index) => index.name).join(', ')}.`);
  }
  return { createdCollections, createdIndexes, verified: true };
}

async function main({ argv = process.argv.slice(2), env = process.env, connection = mongoose, logger = console, models = MODELS } = {}) {
  const options = parseArguments(argv);
  const target = inspectTarget(env.MONGO_URI, options, env.NODE_ENV);
  if (!options.execute) {
    logger.log(`Dry run: validated production target ${target.database} on ${target.host}; no database connection or writes performed.`);
    return { dryRun: true, target, indexes: models.flatMap(schemaIndexSpecs) };
  }
  let connected = false;
  try {
    await connection.connect(env.MONGO_URI, { autoIndex: false });
    connected = true;
    const db = connection.connection.db;
    if (db?.databaseName !== EXPECTED_DATABASE) throw new MigrationError(`Connected database must be exactly ${EXPECTED_DATABASE}; refusing to write.`);
    const result = await provision(db, models);
    logger.log(`Verified required financial indexes; created ${result.createdCollections.length} collection(s) and ${result.createdIndexes.length} index(es).`);
    return result;
  } finally {
    if (connected) await connection.disconnect();
  }
}

if (require.main === module) main().catch((error) => {
  if (error instanceof MigrationError) {
    process.stderr.write(`Affiliate financial index migration failed: ${error.message}\n`);
  } else {
    process.stderr.write(`Affiliate financial index migration failed (${error?.name || 'Error'}); database details were withheld.\n`);
  }
  process.exitCode = 1;
});

module.exports = { EXPECTED_DATABASE, EXPECTED_HOST, MODELS, MigrationError, parseArguments, inspectTarget, isProductionAtlasHostname, schemaIndexSpecs, duplicatePipeline, expectedBsonType, malformedUniqueValuesPipeline, inspectIndexes, provision, main };
