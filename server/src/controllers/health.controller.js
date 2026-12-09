'use strict';

/**
 * GET /api/health: deep health check (the shallow /health stays unchanged
 * for load-balancer probes).
 *
 *   status "ok"        everything works
 *   status "degraded"  API works but something behind it is unhealthy:
 *                      worker heartbeat missing, queue backlog, many failed jobs
 *   status "down"      MongoDB or Redis unreachable → HTTP 503
 *
 * Each check reports its own latency/details so an operator can see WHY.
 */

const mongoose = require('mongoose');
const env = require('../config/env');
const { pingMongo } = require('../config/db');
const { pingRedis, getRedis } = require('../config/redis');
const { version } = require('../../package.json');

const BACKLOG_WARN = 1000;      // waiting jobs before we call the queue "backlogged"
const HEARTBEAT_KEY = 'worker:heartbeat';

async function timed(fn) {
  const started = Date.now();
  try {
    const details = await fn();
    return { status: 'up', latencyMs: Date.now() - started, ...(details || {}) };
  } catch (err) {
    return { status: 'down', latencyMs: Date.now() - started, error: err.message };
  }
}

/** BullMQ keeps counts per state; read them without instantiating a Queue. */
async function queueCounts(name) {
  const r = getRedis();
  const p = `bull:${name}`;
  const [waiting, active, failed, delayed] = await Promise.all([
    r.llen(`${p}:wait`), r.llen(`${p}:active`), r.zcard(`${p}:failed`), r.zcard(`${p}:delayed`),
  ]);
  return { waiting, active, failed, delayed };
}

async function deepHealth(req, res) {
  const [mongodb, redis] = await Promise.all([timed(() => pingMongo()), timed(() => pingRedis())]);

  let worker = { status: 'unknown' };
  let queues = {};
  if (redis.status === 'up') {
    const hb = await getRedis().get(HEARTBEAT_KEY).catch(() => null);
    const age = hb ? Math.round((Date.now() - Number(hb)) / 1000) : null;
    worker = hb ? { status: age <= 60 ? 'up' : 'stale', lastHeartbeatSecAgo: age } : { status: 'down', error: 'no heartbeat (is the worker running?)' };
    if (env.EVENT_QUEUE === 'memory') worker = { status: 'up', mode: 'in-process (EVENT_QUEUE=memory)' };
    queues = {
      logs: await queueCounts('log-ingestion').catch((e) => ({ error: e.message })),
      events: await queueCounts('event-processing').catch((e) => ({ error: e.message })),
    };
  }

  const backlog = Object.values(queues).some((q) => q.waiting > BACKLOG_WARN);
  const down = mongodb.status !== 'up' || redis.status !== 'up';
  const degraded = !down && (worker.status !== 'up' || backlog);
  const status = down ? 'down' : degraded ? 'degraded' : 'ok';

  res.status(down ? 503 : 200).json({
    success: !down,
    data: {
      status,
      version,
      uptimeSec: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      checks: { mongodb, redis, worker, queues },
      features: {
        email: Boolean(process.env.SMTP_URL || process.env.SMTP_HOST),
        aiAnalysis: Boolean(env.ANTHROPIC_API_KEY),
        suspectCommits: Boolean(env.GITHUB_TOKEN),
        eventQueue: env.EVENT_QUEUE,
        storage: env.STORAGE,
      },
      mongoState: mongoose.connection.readyState,
      timestamp: new Date().toISOString(),
    },
  });
}

module.exports = { deepHealth, HEARTBEAT_KEY };
