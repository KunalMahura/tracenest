'use strict';

const { enqueueLogBatch } = require('../queues/logQueue');
const { reserveQuota } = require('./quota.service');
const logger = require('../utils/logger');

/** Valid log levels — anything else defaults to 'info' */
const VALID_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

/** Valid HTTP methods */
const VALID_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const TRACE_ID = /^[0-9a-f]{32}$/;

/** Accepts traceId at the top level (SDK 1.2+) or in meta.traceId; anything malformed is dropped. */
function traceIdOf(raw) {
  const t = raw.traceId || raw.trace_id || (raw.meta && raw.meta.traceId);
  return typeof t === 'string' && TRACE_ID.test(t) && !/^0+$/.test(t) ? t : undefined;
}

/**
 * Normalizes and sanitizes a single raw log entry from the API.
 *
 * - Truncates long strings to prevent oversized documents
 * - Coerces types (e.g. statusCode to integer)
 * - Falls back to safe defaults for missing/invalid fields
 * - Never throws — invalid values get a safe default
 *
 * @param {object} raw  — raw log object from the request body
 * @returns {object}    — sanitized log object ready for the queue
 */
function normalizeLog(raw) {
  const method = raw.method ? String(raw.method).toUpperCase() : undefined;

  return {
    level:      VALID_LEVELS.has(raw.level) ? raw.level : 'info',
    message:    String(raw.message || 'No message').slice(0, 5000),
    method:     VALID_METHODS.has(method) ? method : undefined,
    endpoint:   raw.endpoint    ? String(raw.endpoint).slice(0, 500)   : undefined,
    statusCode: raw.statusCode  ? parseInt(raw.statusCode, 10)         : undefined,
    durationMs: raw.durationMs  ? parseFloat(raw.durationMs)           : undefined,
    stack:      raw.stack       ? String(raw.stack).slice(0, 10000)    : undefined,
    meta:       raw.meta && typeof raw.meta === 'object' ? raw.meta    : undefined,
    traceId:    traceIdOf(raw),

    // Allow SDKs to send the original event timestamp (e.g. when batching with delay)
    // But fall back to now if missing or invalid
    timestamp: raw.timestamp && !isNaN(new Date(raw.timestamp))
      ? new Date(raw.timestamp)
      : new Date(),
  };
}

/**
 * Ingests a batch of raw log entries for a project.
 *
 * Validates batch size, reserves the logs against the project's daily quota,
 * normalizes each entry, then pushes to the Redis queue.
 * The actual MongoDB write happens in the worker process.
 *
 * @param {object}   project  — Project document (from apiKey middleware)
 * @param {object[]} rawLogs  — raw log objects from request
 * @returns {Promise<{ queued: number, quota: object }>}
 * @throws  400 for invalid batches, 429 (with err.quota) when the daily quota is used up
 */
async function ingestBatch(project, rawLogs) {
  if (!Array.isArray(rawLogs) || rawLogs.length === 0) {
    const err = new Error('logs must be a non-empty array');
    err.status = 400;
    throw err;
  }

  const MAX_BATCH = 1000;
  if (rawLogs.length > MAX_BATCH) {
    const err = new Error(`Batch size ${rawLogs.length} exceeds maximum of ${MAX_BATCH}`);
    err.status = 400;
    throw err;
  }

  const quota = await reserveQuota(project, rawLogs.length);
  if (!quota.allowed) {
    const err = new Error(
      `Daily log quota exceeded (${quota.used}/${quota.limit} used, ${rawLogs.length} more requested). ` +
      `Quota resets at ${quota.resetsAt}.`
    );
    err.status = 429;
    err.quota  = quota;
    throw err;
  }

  const normalized = rawLogs.map(normalizeLog);
  await enqueueLogBatch(project._id, normalized);

  logger.debug(`[ingest] Queued ${normalized.length} logs for project ${project._id}`);
  return { queued: normalized.length, quota };
}

module.exports = { ingestBatch, normalizeLog };
