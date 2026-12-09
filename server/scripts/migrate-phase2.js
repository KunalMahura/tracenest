#!/usr/bin/env node
'use strict';

/**
 * One-off migration for error monitoring (Phase 2). Safe to run many times.
 *
 *   docker compose exec api node scripts/migrate-phase2.js
 *   MONGO_URI=... node scripts/migrate-phase2.js
 *
 * 1. Gives every existing project a public key (needed for its DSN).
 * 2. Builds the indexes for Issue / Event / SourceMap, including the TTL
 *    indexes that implement the retention policy:
 *      - events:      EVENT_TTL_DAYS     (default 30)
 *      - source maps: SOURCEMAP_TTL_DAYS (default 90)
 *      - release health hourly counters: 90 days
 *      - issues:      kept (small; they hold the counters and history)
 *
 * Note: TraceNest already stores everything in MongoDB (there is no JSON
 * file database to import), so no data copy is needed.
 */

require('dotenv').config();
const path = require('path');
const mongoose = require('mongoose');

const SRC = path.join(__dirname, '../src');
const env = require(path.join(SRC, 'config/env'));
const Project = require(path.join(SRC, 'models/Project'));
const Issue = require(path.join(SRC, 'models/Issue'));
const Event = require(path.join(SRC, 'models/Event'));
const SourceMap = require(path.join(SRC, 'models/SourceMap'));
const Release = require(path.join(SRC, 'models/Release'));
const ReleaseHealth = require(path.join(SRC, 'models/ReleaseHealth'));

async function main() {
  await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  console.log('Connected to MongoDB');

  const missing = await Project.find({ $or: [{ publicKey: { $exists: false } }, { publicKey: null }] }).select('_id name');
  for (const p of missing) {
    await Project.updateOne({ _id: p._id }, { $set: { publicKey: Project.generatePublicKey(), allowedOrigins: [] } });
    console.log(`  + public key for project "${p.name}"`);
  }
  console.log(`Public keys: ${missing.length} project(s) updated`);

  for (const Model of [Project, Issue, Event, SourceMap, Release, ReleaseHealth]) {
    await Model.syncIndexes();
    console.log(`Indexes synced: ${Model.modelName}`);
  }
  console.log(`Retention: events ${env.EVENT_TTL_DAYS} days, source maps ${env.SOURCEMAP_TTL_DAYS} days`);
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
