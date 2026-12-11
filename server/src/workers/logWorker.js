'use strict';

/**
 * Log Worker Process
 *
 * Consumes jobs from the BullMQ 'log-ingestion' queue.
 * For each job:
 *   1. Enriches raw log entries (adds expiresAt, normalises types)
 *   2. Writes to MongoDB using insertMany (batch = much faster than one-by-one)
 *   3. Emits LOG_BATCH_SAVED event → alert service evaluates rules
 *
 * This runs as a SEPARATE PROCESS from the API server (see docker-compose.yml).
 * Having it separate means a slow MongoDB write never blocks HTTP responses.
 */

// Load env before anything else
require('dotenv').config();

const { Worker } = require('bullmq');

const mongoose                  = require('mongoose');
const { createRedisConnection, getRedis } = require('../config/redis');
const { verifyDependencies }    = require('../config/startup');
const Log                       = require('../models/Log');
const { appEvents, EVENTS, publishEventsToRedis } = require('../utils/events');
const logger                    = require('../utils/logger');
const env                       = require('../config/env');
const { QUEUE_NAME }            = require('../queues/logQueue');
const alertService              = require('../services/alert.service');
const Monitor                   = require('../models/Monitor');
const { runMonitorCheck }       = require('../services/monitor.service');
const { getEventQueue }         = require('../queues/eventQueue');
const { processEventJob, recomputePriorities } = require('../services/eventProcessor');
const { registerIssueAlertListener } = require('../services/issueAlert.service');

const { WORKER_BATCH_SIZE, WORKER_CONCURRENCY } = env;

// ── Uptime monitor scheduler settings ──────────────────────────────
const MONITOR_TICK_MS     = 30_000;  // how often we look for due monitors
const MONITOR_BATCH_LIMIT = 20;      // max monitors checked per tick
const MONITOR_LEASE_MS    = 120_000; // claim lease; runMonitorCheck sets the real nextCheckAt

/**
 * Enriches a raw (pre-normalised) log entry before MongoDB insertion.
 * Adds the expiresAt field required by the TTL index.
 *
 * @param {string|ObjectId} projectId
 * @param {object}          raw        — normalised log from ingest service
 * @returns {object}                   — ready to insert into MongoDB
 */
function enrichLog(projectId, raw) {
  return {
    projectId,
    timestamp:  raw.timestamp ? new Date(raw.timestamp) : new Date(),
    level:      raw.level      || 'info',
    message:    raw.message,
    method:     raw.method,
    endpoint:   raw.endpoint,
    statusCode: raw.statusCode,
    durationMs: raw.durationMs,
    stack:      raw.stack,
    meta:       raw.meta,
    traceId:    raw.traceId,
    expiresAt:  Log.makeExpiresAt(), // TTL field — Mongo deletes doc after LOG_TTL_DAYS
  };
}

/**
 * Processes a single BullMQ job.
 * Splits the job's log array into sub-batches and insertMany's each one.
 *
 * Using sub-batches instead of one giant insertMany:
 *   - Avoids MongoDB 16MB document/batch limits
 *   - Gives finer-grained retry granularity
 */
async function processJob(job) {
  const { projectId, logs } = job.data;

  if (!logs || logs.length === 0) {
    logger.warn(`Job ${job.id}: empty logs array, skipping`);
    return;
  }

  const enriched = logs.map((raw) => enrichLog(projectId, raw));

  // Split into WORKER_BATCH_SIZE chunks for insertMany
  let totalSaved = 0;
  for (let i = 0; i < enriched.length; i += WORKER_BATCH_SIZE) {
    const chunk = enriched.slice(i, i + WORKER_BATCH_SIZE);

    // ordered: false → continue inserting even if one document fails (e.g. TTL conflict)
    await Log.insertMany(chunk, { ordered: false });
    totalSaved += chunk.length;
  }

  logger.info(`[worker] Job ${job.id}: saved ${totalSaved} logs for project ${projectId}`);

  // Emit event — alert service evaluates rules for this project
  appEvents.emit(EVENTS.LOG_BATCH_SAVED, { projectId, count: totalSaved });
}

/**
 * Claims up to MONITOR_BATCH_LIMIT due monitors and checks them in parallel.
 *
 * Each claim is an atomic findOneAndUpdate that pushes nextCheckAt forward by
 * a lease, so if several worker replicas tick at the same time each monitor is
 * claimed by exactly one of them. If a worker dies mid-check, the lease simply
 * expires and another worker picks the monitor up.
 */
let monitorTickRunning = false;
async function runDueMonitors() {
  if (monitorTickRunning) return; // previous tick still in flight
  monitorTickRunning = true;
  try {
    const claimed = [];
    for (let i = 0; i < MONITOR_BATCH_LIMIT; i++) {
      const now = new Date();
      const monitor = await Monitor.findOneAndUpdate(
        { enabled: true, nextCheckAt: { $lte: now } },
        { $set: { nextCheckAt: new Date(now.getTime() + MONITOR_LEASE_MS) } },
        { sort: { nextCheckAt: 1 }, new: true }
      ).lean();
      if (!monitor) break;
      claimed.push(monitor);
    }

    if (claimed.length === 0) return;

    const results = await Promise.allSettled(claimed.map((m) => runMonitorCheck(m)));
    const failed  = results.filter((r) => r.status === 'rejected');
    failed.forEach((r) => logger.error(`[worker] Monitor check failed: ${r.reason?.message || r.reason}`));
    logger.info(`[worker] Ran ${claimed.length} uptime check(s)${failed.length ? `, ${failed.length} failed` : ''}`);
  } catch (err) {
    logger.error(`[worker] Monitor scheduler error: ${err.message}`);
  } finally {
    monitorTickRunning = false;
  }
}

/**
 * Starts the worker.
 * Connects to MongoDB, wires up the alert listener, then starts consuming jobs.
 *
 * @param {{ embedded?: boolean }} [opts]
 *   embedded: true → running INSIDE the API process (RUN_WORKER_IN_API=true,
 *   for hosts whose free plan has no background workers, e.g. Render).
 *   Then events are already on the API's local event bus (no Redis bridge,
 *   which would deliver every live-feed update twice) and the API owns the
 *   process signals; the API calls the returned stop() on shutdown.
 * @returns {Promise<{ stop: () => Promise<void> }>}
 */
async function startWorker({ embedded = false } = {}) {
  logger.info(`Starting log worker${embedded ? ' (embedded in the API process)' : ''}...`);
  await verifyDependencies();

  // Forward saved-batch and alert events to the API process (SSE live feed)
  if (!embedded) publishEventsToRedis(getRedis());

  // Wire up alert evaluation — runs after every saved batch
  appEvents.on(EVENTS.LOG_BATCH_SAVED, async ({ projectId }) => {
    try {
      await alertService.evaluateRules(projectId);
    } catch (err) {
      logger.error('[worker] Alert evaluation error:', err.message);
    }
  });

  const worker = new Worker(QUEUE_NAME, processJob, {
    connection:  createRedisConnection(),
    concurrency: WORKER_CONCURRENCY,
  });

  worker.on('completed', (job) => {
    logger.info(`[worker] Job ${job.id} completed successfully`);
  });

  worker.on('failed', (job, err) => {
    logger.error(`[worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}): ${err.message}`);
  });

  worker.on('error', (err) => {
    logger.error('[worker] Worker error:', err.message);
  });

  logger.info(
    `Log worker ready (queue="${QUEUE_NAME}", concurrency=${WORKER_CONCURRENCY}, batchSize=${WORKER_BATCH_SIZE})`
  );

  // Error events (Phase 2): fingerprint → group into issues → store
  const eventQueue = getEventQueue();
  if (eventQueue.kind === 'bullmq') {
    eventQueue.process(processEventJob, { concurrency: WORKER_CONCURRENCY });
    registerIssueAlertListener(); // new issue / spike / regression / bad release alerts
    logger.info(`Event worker ready (queue="event-processing", concurrency=${WORKER_CONCURRENCY})`);
  } else {
    logger.warn('EVENT_QUEUE=memory: error events are processed inside the API process, not this worker');
  }

  // Heartbeat for GET /api/health: "the worker is alive" (TTL 90 s, refreshed every 15 s)
  const beat = () => getRedis().set('worker:heartbeat', Date.now(), 'EX', 90).catch(() => {});
  beat();
  const heartbeatInterval = setInterval(beat, 15 * 1000);

  // Issue priority recompute (recency decays) — every 10 minutes
  const priorityInterval = setInterval(() => {
    recomputePriorities()
      .then((r) => r.changed && logger.info(`[worker] priorities: ${r.changed}/${r.checked} updated`))
      .catch((err) => logger.error(`[worker] priority recompute failed: ${err.message}`));
  }, 10 * 60 * 1000);

  // Uptime monitor scheduler — first tick right away, then every 30s
  runDueMonitors();
  const monitorInterval = setInterval(runDueMonitors, MONITOR_TICK_MS);
  logger.info(`Uptime monitor scheduler ready (every ${MONITOR_TICK_MS / 1000}s, up to ${MONITOR_BATCH_LIMIT} per tick)`);

  // Stops timers and queue consumers, waiting for in-progress jobs to finish
  const stop = async () => {
    clearInterval(monitorInterval);
    clearInterval(priorityInterval);
    clearInterval(heartbeatInterval);
    await worker.close();
    if (eventQueue.kind === 'bullmq') await eventQueue.close();
  };

  if (!embedded) {
    // Graceful shutdown — wait for in-progress jobs to finish
    const gracefulShutdown = async (signal) => {
      logger.info(`[worker] ${signal} received — closing worker gracefully...`);
      await stop();
      await Promise.allSettled([getRedis().quit(), mongoose.connection.close()]);
      logger.info('[worker] Worker closed');
      process.exit(0);
    };

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

    process.on('unhandledRejection', (reason) => {
      logger.error('[worker] Unhandled rejection:', reason);
    });
  }

  return { stop };
}

// Run as its own process (`node src/workers/logWorker.js`), but not when the
// API requires this file to embed the worker (RUN_WORKER_IN_API=true).
if (require.main === module) {
  startWorker().catch((err) => {
    logger.error(`FATAL: ${err.message}`);
    logger.error('TraceNest worker is exiting because a required dependency is unavailable.');
    process.exit(1);
  });
}

module.exports = { startWorker };
