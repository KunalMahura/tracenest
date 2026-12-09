'use strict';

/**
 * Per-request trace context for Node (Phase 4).
 *
 * AsyncLocalStorage keeps a value "attached" to one request across every
 * await, callback and timer that request triggers, without passing it
 * around by hand. So deep inside a route handler, `currentTrace()` still
 * returns THIS request's trace id, and every log/error captured there is
 * stamped with it, even with thousands of concurrent requests.
 */

const { AsyncLocalStorage } = require('async_hooks');
const { parseTraceparent, randomHex } = require('./core/trace');

const storage = new AsyncLocalStorage();

/** Continues the caller's trace if a valid traceparent header came in, else starts a new one. */
function traceFromHeaders(headers) {
  const parent = parseTraceparent(headers && headers.traceparent);
  return {
    traceId: parent ? parent.traceId : randomHex(16),
    spanId: randomHex(8),
    parentSpanId: parent ? parent.parentSpanId : undefined,
  };
}

function runWithTrace(ctx, fn) {
  return storage.run(ctx, fn);
}

function currentTrace() {
  return storage.getStore();
}

module.exports = { traceFromHeaders, runWithTrace, currentTrace };
