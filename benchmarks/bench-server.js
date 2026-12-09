#!/usr/bin/env node
'use strict';

/**
 * Starts the REAL TraceNest Express app for load testing the error-ingest
 * path without MongoDB:
 *   - STORAGE=memory   project lookups come from memory (in production they
 *                      are cached for 30 s anyway, so this matches the hot path)
 *   - EVENT_QUEUE=bullmq  events are queued in Redis exactly as in production
 *                      (no worker runs, so this measures the API alone)
 * Seeds BENCH_PROJECTS projects and writes their DSN query strings to
 * benchmarks/.bench-projects.json for k6.
 *
 *   REDIS_HOST=localhost node benchmarks/bench-server.js
 */

process.env.STORAGE = 'memory';
process.env.EVENT_QUEUE = process.env.EVENT_QUEUE || 'bullmq';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'warn';
process.env.DEFAULT_DAILY_EVENT_QUOTA = '100000000';

const fs = require('fs');
const path = require('path');
const app = require('../server/src/app');
const { getStore } = require('../server/src/storage');

const N = Number(process.env.BENCH_PROJECTS) || 20;
const store = getStore();
const projects = Array.from({ length: N }, (_, i) =>
  store._addProject({ userId: 'bench', name: `bench-${i}`, publicKey: `pk_bench_${i}_${Date.now()}`, dailyEventQuota: 1e8 }));

fs.writeFileSync(path.join(__dirname, '.bench-projects.json'),
  JSON.stringify(projects.map((p) => `project=${p._id}&key=${p.publicKey}`)));

const port = Number(process.env.PORT) || 3100;
app.listen(port, () => console.log(`bench API on :${port} with ${N} projects (queue: ${process.env.EVENT_QUEUE})`));
