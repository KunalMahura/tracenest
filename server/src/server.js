'use strict';

/**
 * server.js — Entry point for the TraceNest API process.
 *
 * Responsibilities:
 *   - Verify MongoDB and Redis are reachable BEFORE accepting requests
 *   - Bridge worker events (saved logs, alerts) from Redis into the SSE feed
 *   - Start the HTTP server
 *   - Handle graceful shutdown on SIGTERM / SIGINT
 *   - Catch unhandled errors to prevent silent process hangs
 *
 * Note: This file only wires infrastructure.
 * All Express logic lives in app.js.
 */

const http     = require('http');
const mongoose = require('mongoose');

const env    = require('./config/env');
const logger = require('./utils/logger');
const app    = require('./app');
const { verifyDependencies }       = require('./config/startup');
const { createRedisConnection, getRedis } = require('./config/redis');
const { subscribeEventsFromRedis } = require('./utils/events');
const { getEventQueue }            = require('./queues/eventQueue');
const { processEventJob }          = require('./services/eventProcessor');

const server = http.createServer(app);
let subscriber = null;
let embeddedWorker = null; // set when RUN_WORKER_IN_API=true

async function start() {
  try {
    await verifyDependencies();

    // Dedicated connection — a subscribed ioredis client can't run other commands
    subscriber = createRedisConnection();
    await subscribeEventsFromRedis(subscriber, logger);

    // With EVENT_QUEUE=memory there is no separate worker for error events:
    // process them here (handy for a one-process demo; use bullmq in production).
    if (getEventQueue().kind === 'memory') {
      getEventQueue().process(processEventJob, { concurrency: 2 });
      require('./services/issueAlert.service').registerIssueAlertListener();
      logger.warn('EVENT_QUEUE=memory — error events are processed in the API process');
    }

    // Free hosting plans without background workers (e.g. Render free):
    // run the log/event worker, alerts, uptime monitors and priority
    // recompute inside this process. On Railway/Docker keep it separate.
    if (env.RUN_WORKER_IN_API) {
      embeddedWorker = await require('./workers/logWorker').startWorker({ embedded: true });
      logger.info('RUN_WORKER_IN_API=true — worker running inside the API process');
    }

    server.listen(env.PORT, () => {
      logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
      logger.info(`  TraceNest API  |  port ${env.PORT}  |  ${env.NODE_ENV}`);
      logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    });
  } catch (err) {
    logger.error(`FATAL: ${err.message}`);
    logger.error('TraceNest API is exiting because a required dependency is unavailable.');
    process.exit(1);
  }
}

// ── Graceful shutdown ──────────────────────────────────────────────
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received — shutting down gracefully`);

  // Force-kill if shutdown takes too long (e.g. open SSE connections)
  setTimeout(() => {
    logger.error('Shutdown timeout exceeded — forcing exit');
    process.exit(1);
  }, 10_000).unref();

  // Stop accepting new connections; finish in-flight requests
  server.close(async () => {
    logger.info('HTTP server closed');
    if (embeddedWorker) await embeddedWorker.stop().catch(() => {});
    await Promise.allSettled([
      subscriber?.quit(),
      getRedis().quit(),
      mongoose.connection.close(),
    ]);
    process.exit(0);
  });
  // SSE connections never end on their own — close idle keep-alives
  server.closeIdleConnections?.();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

// ── Unhandled errors — log them and exit ──────────────────────────
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection:', reason);
  if (env.isProd) process.exit(1);
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception:', err.message, err.stack);
  process.exit(1); // Always exit on uncaught — process state is unknown
});

start();
