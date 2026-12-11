'use strict';

const { body } = require('express-validator');
const env = require('../config/env');
const { getRedis } = require('../config/redis');
const { getEventQueue } = require('../queues/eventQueue');
const { reserveQuota, setQuotaHeaders } = require('../services/quota.service');
const { scrub, scrubString } = require('../utils/scrub');

const LEVELS = ['debug', 'info', 'warning', 'error', 'fatal'];

/**
 * The SDK sends text/plain (to avoid a CORS preflight), so this route parses
 * the body itself. Accepts { events: [...] }, a bare array, or a single event.
 */
function parseEventsBody(req, res, next) {
  let parsed = req.body;
  if (typeof parsed === 'string' || Buffer.isBuffer(parsed)) {
    try { parsed = JSON.parse(String(parsed)); }
    catch (_) { return res.status(400).json({ success: false, error: 'Body must be JSON' }); }
  }
  if (Array.isArray(parsed)) parsed = { events: parsed };
  else if (parsed && !Array.isArray(parsed.events) && parsed.event_id) parsed = { events: [parsed] };
  req.body = parsed || {};
  next();
}

/** express-validator rules for one batch. Unknown fields are ignored, not rejected (forward compatible SDKs). */
const validateEvents = [
  body('events').isArray({ min: 1, max: env.MAX_EVENTS_PER_REQUEST })
    .withMessage(`events must be an array of 1-${env.MAX_EVENTS_PER_REQUEST} events`),
  body('events.*.event_id').isUUID().withMessage('event_id must be a UUID'),
  body('events.*.message').optional().isString().isLength({ max: 5000 }),
  body('events.*.type').optional().isString().isLength({ max: 200 }),
  body('events.*.level').optional().isIn(LEVELS),
  body('events.*.timestamp').optional().isISO8601(),
  body('events.*.stack').optional().isString().isLength({ max: 20000 }),
  body('events.*.release').optional().isString().isLength({ max: 200 }),
  body('events.*.environment').optional().isString().isLength({ max: 100 }),
  body('events.*.url').optional().isString().isLength({ max: 2000 }),
  body('events.*.breadcrumbs').optional().isArray({ max: 100 }),
  body('events.*.fingerprint').optional().isArray({ max: 10 }),
  body('events.*.trace_id').optional().matches(/^[0-9a-f]{32}$/),
];

/**
 * Drops events whose event_id we've seen in the last DEDUPE_TTL_SEC.
 * Redis SET NX is atomic, so two API replicas receiving the same retried
 * batch can't both accept it. One pipeline = one round trip per batch.
 */
async function dedupe(projectId, events) {
  const pipe = getRedis().pipeline();
  events.forEach((e) => pipe.set(`dedupe:${projectId}:${e.event_id}`, '1', 'EX', env.DEDUPE_TTL_SEC, 'NX'));
  const results = await pipe.exec();
  return events.filter((_, i) => results[i][1] === 'OK');
}

/** Server-side scrub + shape. Only known fields are kept. */
function sanitize(e) {
  return {
    event_id:    e.event_id,
    timestamp:   e.timestamp,
    level:       e.level || 'error',
    platform:    typeof e.platform === 'string' ? e.platform.slice(0, 50) : undefined,
    message:     scrubString(String(e.message || e.type || 'Unknown error')),
    type:        e.type,
    stack:       e.stack ? scrubString(e.stack) : undefined,
    mechanism:   typeof e.mechanism === 'string' ? e.mechanism.slice(0, 50) : undefined,
    url:         e.url ? scrubString(e.url) : undefined,
    release:     e.release,
    environment: e.environment,
    user:        e.user && typeof e.user.id_hash === 'string' ? { id_hash: e.user.id_hash.slice(0, 128) } : undefined,
    trace_id:    e.trace_id,
    context:     e.context ? scrub(e.context) : undefined,
    tags:        e.tags ? scrub(e.tags) : undefined,
    extra:       e.extra ? scrub(e.extra) : undefined,
    breadcrumbs: Array.isArray(e.breadcrumbs) ? scrub(e.breadcrumbs.slice(-100)) : undefined,
    fingerprint: Array.isArray(e.fingerprint) ? e.fingerprint.map((x) => String(x).slice(0, 200)) : undefined,
    sdk:         e.sdk ? scrub(e.sdk) : undefined,
  };
}

/**
 * POST /api/ingest/events
 * Validates → dedupes → reserves quota → queues → 202 Accepted.
 * Grouping happens later in the worker, so this stays fast under load.
 */
async function ingestEvents(req, res, next) {
  try {
    const project = req.project;
    const all = req.body.events;
    const fresh = await dedupe(project._id, all);
    const duplicates = all.length - fresh.length;

    if (fresh.length === 0) {
      return res.status(202).json({ success: true, data: { accepted: 0, duplicates } });
    }

    const quota = await reserveQuota(project, fresh.length, 'events');
    setQuotaHeaders(res, quota);
    if (!quota.allowed) {
      // Let the SDK retry these later: forget their dedupe keys.
      await getRedis().del(...fresh.map((e) => `dedupe:${project._id}:${e.event_id}`));
      res.setHeader('Retry-After', Math.max(1, Math.ceil((new Date(quota.resetsAt) - Date.now()) / 1000)));
      return res.status(429).json({ success: false, error: 'Daily event quota exceeded', data: { quota } });
    }

    await getEventQueue().add({ projectId: String(project._id), events: fresh.map(sanitize) });
    res.status(202).json({ success: true, data: { accepted: fresh.length, duplicates, quota } });
  } catch (err) {
    next(err);
  }
}

// ── Sessions (Phase 5: release health) ─────────────────────────────

/** Body: { sessions: [{ sid, status: 'started'|'errored'|'crashed', release, environment?, did?, timestamp? }] } */
function parseSessionsBody(req, res, next) {
  let parsed = req.body;
  if (typeof parsed === 'string' || Buffer.isBuffer(parsed)) {
    try { parsed = JSON.parse(String(parsed)); }
    catch (_) { return res.status(400).json({ success: false, error: 'Body must be JSON' }); }
  }
  req.body = Array.isArray(parsed) ? { sessions: parsed } : (parsed || {});
  next();
}

const validateSessions = [
  body('sessions').isArray({ min: 1, max: 100 }).withMessage('sessions must be an array of 1-100 updates'),
  body('sessions.*.sid').isUUID(),
  body('sessions.*.status').isIn(['started', 'errored', 'crashed']),
  body('sessions.*.release').isString().isLength({ min: 1, max: 200 }),
  // optional({ values: 'null' }): SDK 1.2.0 builds before the fix sent "did": null
  body('sessions.*.environment').optional({ values: 'null' }).isString().isLength({ max: 100 }),
  body('sessions.*.did').optional({ values: 'null' }).isString().isLength({ max: 128 }),
  body('sessions.*.timestamp').optional({ values: 'null' }).isISO8601(),
];

/**
 * POST /api/ingest/sessions
 * Sessions are tiny and needed for accurate percentages, so they are not
 * sampled and don't use the event quota (the rate limiter still applies).
 * Dedupe on (sid, status) keeps retried updates from double counting.
 */
async function ingestSessions(req, res, next) {
  try {
    const project = req.project;
    const all = req.body.sessions;
    const pipe = getRedis().pipeline();
    all.forEach((s) => pipe.set(`sdedupe:${project._id}:${s.sid}:${s.status}`, '1', 'EX', env.DEDUPE_TTL_SEC, 'NX'));
    const results = await pipe.exec();
    const fresh = all.filter((_, i) => results[i][1] === 'OK').map((s) => ({
      sid: s.sid, status: s.status, release: s.release, environment: s.environment,
      did: s.did, timestamp: s.timestamp,
    }));
    if (fresh.length) await getEventQueue().add({ kind: 'sessions', projectId: String(project._id), sessions: fresh });
    res.status(202).json({ success: true, data: { accepted: fresh.length, duplicates: all.length - fresh.length } });
  } catch (err) {
    next(err);
  }
}

module.exports = { parseEventsBody, validateEvents, ingestEvents, sanitize, parseSessionsBody, validateSessions, ingestSessions };
