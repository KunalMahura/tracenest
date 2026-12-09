#!/usr/bin/env node
'use strict';

/**
 * Phase 3 migration (alerting). Safe to run many times.
 *   1. Projects with no issue alert rules get the defaults
 *      ("New issue" + "Resolved issue came back", emailed to the owner).
 *   2. Builds indexes for AlertRule / Alert / AlertDelivery (delivery log TTL: 30 days).
 */

require('dotenv').config();
const path = require('path');
const mongoose = require('mongoose');

const SRC = path.join(__dirname, '../src');
const env = require(path.join(SRC, 'config/env'));
const Project = require(path.join(SRC, 'models/Project'));
const AlertRule = require(path.join(SRC, 'models/AlertRule'));
const Alert = require(path.join(SRC, 'models/Alert'));
const AlertDelivery = require(path.join(SRC, 'models/AlertDelivery'));
const { createDefaultAlertRules } = require(path.join(SRC, 'controllers/project.controller'));

async function main() {
  await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  const projects = await Project.find().select('_id name').lean();
  let added = 0;
  for (const p of projects) {
    const has = await AlertRule.exists({ projectId: p._id, conditionType: { $in: AlertRule.ISSUE_TYPES } });
    if (!has) { await createDefaultAlertRules(p._id); added++; console.log(`  + default issue alerts for "${p.name}"`); }
  }
  console.log(`Default alert rules added to ${added} of ${projects.length} project(s)`);
  for (const Model of [AlertRule, Alert, AlertDelivery]) {
    await Model.syncIndexes();
    console.log(`Indexes synced: ${Model.modelName}`);
  }
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
