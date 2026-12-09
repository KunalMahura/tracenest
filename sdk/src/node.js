'use strict';

/**
 * @tracenest/sdk/node: automatic error capture for Node.js services.
 *
 *   const TraceNest = require('@tracenest/sdk/node');
 *   TraceNest.init({ dsn: process.env.TRACENEST_DSN, release: '1.4.0', environment: 'production' });
 *   // ...routes...
 *   app.use(TraceNest.expressErrorHandler()); // after your routes
 *
 * Captures automatically: uncaughtException, unhandledRejection.
 */

const http   = require('http');
const https  = require('https');
const os     = require('os');
const crypto = require('crypto');
const { ErrorClient, VERSION } = require('./core/client');
const { traceFromHeaders, runWithTrace, currentTrace } = require('./node-context');

let client = null;
let installed = false;

const platform = {
  name: 'node',

  send(url, body) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.request(u, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': 'tracenest-node/' + VERSION,
        },
      }, (res) => {
        res.resume(); // we only need the status code
        res.on('end', () => resolve({ status: res.statusCode, retryAfter: Number(res.headers['retry-after']) || 0 }));
      });
      req.setTimeout(5000, () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(body);
    });
  },

  hash(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
  },

  context() {
    return {
      runtime: {
        runtime: { name: 'node', version: process.version },
        os: { name: os.platform(), version: os.release() },
      },
    };
  },

  debug(msg) { process.stderr.write('[TraceNest] ' + msg + '\n'); },

  // Errors captured while handling a request carry that request's trace id.
  currentTraceId() {
    const t = currentTrace();
    return t ? t.traceId : undefined;
  },
};

/**
 * Called for fatal errors. Adding a listener for 'uncaughtException' or
 * 'unhandledRejection' tells Node "I'll handle it", which would stop the
 * process from crashing as it normally does. Silently keeping a broken process
 * alive is dangerous, so if we are the ONLY listener we keep Node's default
 * behaviour: send the event (waiting at most 2s), print the error, exit(1).
 */
function fatal(err, event, mechanism) {
  if (client) client.captureException(err, { level: 'fatal', mechanism });
  const othersHandleIt = process.listenerCount(event) > 1;
  if (othersHandleIt || (client && client.options.exitOnFatal === false)) return;

  const done = () => {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + '\n');
    process.exit(1);
  };
  const timer = setTimeout(done, 2000);
  (client ? client.flush() : Promise.resolve()).then(() => { clearTimeout(timer); done(); });
}

function installProcessHandlers() {
  process.on('uncaughtException', (err) => fatal(err, 'uncaughtException', 'uncaughtException'));
  process.on('unhandledRejection', (reason) => fatal(reason, 'unhandledRejection', 'unhandledRejection'));
  // Best-effort delivery of anything still queued when the event loop empties.
  process.once('beforeExit', () => { if (client) client.flush(); });
}

/**
 * Express/Connect middleware (register FIRST, before your routes).
 * Reads the incoming W3C `traceparent` header (sent by the browser SDK when the
 * URL matches tracePropagationTargets) or starts a new trace, and makes it the
 * current trace for everything this request does (AsyncLocalStorage).
 * Also available as req.tracenest.traceId.
 */
function requestHandler() {
  return function tracenestRequestHandler(req, _res, next) {
    let ctx;
    try { ctx = traceFromHeaders(req.headers); req.tracenest = ctx; } catch (_) { return next(); }
    runWithTrace(ctx, next);
  };
}

/**
 * Express error middleware. Register AFTER your routes. It records the error
 * and passes it on unchanged, so your own error handler still runs.
 */
function expressErrorHandler() {
  // Express detects error handlers by their 4 parameters, so keep all four.
  return function tracenestExpressErrorHandler(err, req, _res, next) {
    try {
      if (client) {
        const route = req && req.route && req.route.path ? (req.baseUrl || '') + req.route.path : undefined;
        client.captureException(err, {
          mechanism: 'express',
          tags: route ? { route } : undefined,
          extra: req ? { method: req.method, url: req.originalUrl || req.url } : undefined,
        });
      }
    } catch (_) { /* never break the request */ }
    next(err);
  };
}

/** @param {import('../index').NodeErrorOptions} options */
function init(options) {
  client = new ErrorClient(options, platform);
  if (!installed && (!options || options.autoCapture !== false)) {
    installed = true;
    installProcessHandlers();
  }
  return client;
}

module.exports = {
  init,
  expressErrorHandler,
  requestHandler,
  /** { traceId, spanId } of the request being handled, or undefined. */
  getTraceContext: () => currentTrace(),
  captureException: (err, ctx) => (client ? client.captureException(err, ctx) : undefined),
  captureMessage:   (msg, lvl) => (client ? client.captureMessage(msg, lvl) : undefined),
  setUser:          (user) => { if (client) client.setUser(user); },
  setTag:           (k, v) => { if (client) client.setTag(k, v); },
  addBreadcrumb:    (c) => { if (client) client.addBreadcrumb(c); },
  flush:            () => (client ? client.flush() : Promise.resolve()),
  getClient:        () => client,
  SDK_VERSION:      VERSION,
};
