'use strict';

/**
 * Event queue behind a tiny interface, so the ingest API does not care how
 * jobs are delivered:
 *
 *   queue.add(data)                         → Promise (job accepted)
 *   queue.process(handler, { concurrency }) → start consuming
 *   queue.close()
 *
 * Implementations (EVENT_QUEUE env):
 *   'bullmq' (default): Redis-backed. Jobs survive API restarts, are retried
 *                       with exponential backoff, and are consumed by the
 *                       separate worker process (workers/logWorker.js).
 *   'memory':           in-process array. Used by tests and for a quick
 *                       single-process demo; jobs are lost on restart.
 */

const env = require('../config/env');
const logger = require('../utils/logger');

const QUEUE_NAME = 'event-processing';

function createMemoryQueue() {
  const jobs = [];
  let handler = null;
  let running = 0;
  let concurrency = 1;
  let idleWaiters = [];

  const pump = () => {
    while (handler && running < concurrency && jobs.length) {
      const job = jobs.shift();
      running++;
      Promise.resolve()
        .then(() => handler({ data: job }))
        .catch((err) => logger.error(`[eventQueue:memory] job failed: ${err.message}`))
        .finally(() => {
          running--;
          if (jobs.length) pump();
          else if (running === 0) { idleWaiters.forEach((r) => r()); idleWaiters = []; }
        });
    }
  };

  return {
    kind: 'memory',
    async add(data) { jobs.push(data); setImmediate(pump); },
    process(fn, opts = {}) { handler = fn; concurrency = opts.concurrency || 1; setImmediate(pump); },
    /** Tests: resolves once every queued job has been processed. */
    drain() {
      if (!jobs.length && running === 0) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    async close() { handler = null; },
  };
}

function createBullQueue() {
  // Required lazily so the memory queue (tests) never opens Redis connections for BullMQ.
  const { Queue, Worker } = require('bullmq');
  const { createRedisConnection } = require('../config/redis');

  const queue = new Queue(QUEUE_NAME, {
    connection: createRedisConnection(),
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 1000 },
    },
  });
  queue.on('error', (err) => logger.error('EventQueue error:', err.message || String(err)));
  let worker = null;

  return {
    kind: 'bullmq',
    queue,
    add(data) { return queue.add('process-events', data); },
    process(fn, opts = {}) {
      worker = new Worker(QUEUE_NAME, fn, { connection: createRedisConnection(), concurrency: opts.concurrency || 5 });
      worker.on('failed', (job, err) => logger.error(`[eventWorker] job ${job && job.id} failed: ${err.message}`));
      return worker;
    },
    async close() { await Promise.allSettled([worker && worker.close(), queue.close()]); },
  };
}

let instance = null;

function getEventQueue() {
  if (!instance) instance = env.EVENT_QUEUE === 'memory' ? createMemoryQueue() : createBullQueue();
  return instance;
}

module.exports = { getEventQueue, createMemoryQueue, QUEUE_NAME };
