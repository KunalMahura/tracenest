'use strict';

/**
 * @tracenest/sdk/browser: automatic error capture for websites.
 *
 *   import * as TraceNest from '@tracenest/sdk/browser';
 *   TraceNest.init({ dsn: 'https://<publicKey>@api.example.com/<projectId>', release: '1.4.0', environment: 'production' });
 *
 * or with a <script> tag (dist/tracenest.min.js exposes window.TraceNest).
 *
 * What it captures automatically:
 *   - uncaught errors (window 'error')          - unhandled promise rejections
 *   - console.error calls                       - fetch/XHR responses ≥ 400, network errors, timeouts
 * Breadcrumbs (last 20): clicks, navigations (pushState/popstate/hashchange), network calls.
 *
 * Golden rule: the SDK must never break the host page. Every hook wraps OUR
 * code in try/catch and always calls/returns the original behaviour unchanged.
 */

const { ErrorClient, VERSION } = require('./core/client');
const { Transport } = require('./core/transport');
const { uuid4 } = require('./core/util');
const { scrubString } = require('./core/scrub');
const { newTraceparent, shouldPropagate } = require('./core/trace');

const g = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : {});

// Keep references to the ORIGINAL fetch/XHR before we patch them, so the SDK's
// own requests are never captured (that would loop forever on a failing server).
const nativeFetch = g.fetch ? g.fetch.bind(g) : null;

let client = null;      // current client; integrations read it lazily, so init() can be called again
let installed = false;  // global hooks are installed once per page

// ── Platform adapter (what ErrorClient needs from the browser) ─────

const platform = {
  name: 'javascript',

  // text/plain is a "simple" content type → no CORS preflight request, so one
  // round-trip per batch. The server parses the body as JSON regardless.
  send(url, body) {
    if (nativeFetch) {
      return nativeFetch(url, {
        method: 'POST', body, credentials: 'omit',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        keepalive: body.length < 60000, // keepalive bodies are limited to 64 KB by browsers
      }).then((r) => ({ status: r.status, retryAfter: Number(r.headers.get('Retry-After')) || 0 }));
    }
    return new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.__tnSkip = true; // tells our XHR hook to ignore this request
      x.open('POST', url);
      x.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
      x.onloadend = () => resolve({ status: x.status });
      x.send(body);
    });
  },

  beacon(url, body) {
    if (g.navigator && typeof g.navigator.sendBeacon === 'function') g.navigator.sendBeacon(url, body);
  },

  // SHA-256 via Web Crypto (async). Only available on https:// or localhost.
  hash(text) {
    const subtle = g.crypto && g.crypto.subtle;
    if (!subtle || typeof TextEncoder === 'undefined') return Promise.reject(new Error('no subtle crypto'));
    return subtle.digest('SHA-256', new TextEncoder().encode(text)).then((buf) =>
      Array.from(new Uint8Array(buf), (b) => (b < 16 ? '0' : '') + b.toString(16)).join(''));
  },

  context() {
    return {
      url: g.location ? g.location.href : undefined,
      runtime: parseUserAgent(g.navigator ? g.navigator.userAgent : ''),
    };
  },

  debug(msg) { if (g.console && nativeConsoleError) nativeConsoleError.call(g.console, '[TraceNest] ' + msg); },
};

/** Small user-agent parser: browser + OS name/version. Order matters (Edge's UA also says "Chrome"). */
function parseUserAgent(ua) {
  const pick = (re) => { const m = ua.match(re); return m ? m[1] : undefined; };
  let browser = 'Unknown', bv;
  if ((bv = pick(/Edg\/([\d.]+)/))) browser = 'Edge';
  else if ((bv = pick(/OPR\/([\d.]+)/))) browser = 'Opera';
  else if ((bv = pick(/Firefox\/([\d.]+)/))) browser = 'Firefox';
  else if ((bv = pick(/Chrome\/([\d.]+)/))) browser = 'Chrome';
  else if ((bv = pick(/Version\/([\d.]+).*Safari/))) browser = 'Safari';
  let os = 'Unknown', ov;
  if ((ov = pick(/Windows NT ([\d.]+)/))) os = 'Windows';
  else if ((ov = pick(/(?:iPhone|iPad|iPod).*? OS ([\d_]+)/))) { os = 'iOS'; ov = ov.replace(/_/g, '.'); }
  else if ((ov = pick(/Android ([\d.]+)/))) os = 'Android';
  else if ((ov = pick(/Mac OS X ([\d_.]+)/))) { os = 'macOS'; ov = ov.replace(/_/g, '.'); }
  else if (/Linux/.test(ua)) os = 'Linux';
  return { browser: { name: browser, version: bv }, os: { name: os, version: ov } };
}

// ── Helpers ────────────────────────────────────────────────────────

function safe(fn) { try { fn(); } catch (_) { /* never break the host page */ } }
function crumb(c) { if (client) client.addBreadcrumb(c); }

/** Turns a URL into a short, scrubbed form for breadcrumbs and titles. */
function shortUrl(u) {
  try { return scrubString(String(u)).slice(0, 300); } catch (_) { return ''; }
}

function isOwnRequest(url) {
  return client && String(url).indexOf(client.dsn.origin + '/api/ingest') === 0;
}

/** Element → "button#save.btn.primary" (no text content, which could be PII). */
function describeElement(el) {
  if (!el || !el.tagName) return 'unknown';
  let s = el.tagName.toLowerCase();
  if (el.id) s += '#' + el.id;
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
  if (cls.length) s += '.' + cls.join('.');
  const name = el.getAttribute && el.getAttribute('name');
  if (name) s += '[name="' + name + '"]';
  return s;
}

/**
 * Shared handling for a finished network call (fetch or XHR):
 * always a breadcrumb; an event when it failed.
 */
function onRequestDone(kind, method, url, status, startedAt, failure, traceId) {
  safe(() => {
    if (!client) return;
    const durationMs = Date.now() - startedAt;
    const u = shortUrl(url);
    const data = { method, url: u, status, durationMs };
    if (traceId) data.traceId = traceId; // lets the issue page find this call's backend logs
    crumb({ category: kind, level: failure || status >= 400 ? 'error' : 'info', data });
    if (client.options.captureFailedRequests === false) return;
    const ctx = { level: 'error', mechanism: kind, extra: data, trace_id: traceId };
    if (failure) {
      client.captureMessage(failure + ': ' + method + ' ' + u, ctx);
    } else if (status >= 400) {
      client.captureMessage('HTTP ' + status + ': ' + method + ' ' + u, ctx);
    }
  });
}

/** traceparent for this URL, if it matches tracePropagationTargets (else null). */
function traceFor(url) {
  if (!client || !shouldPropagate(url, client.options.tracePropagationTargets, g.location && g.location.href)) return null;
  return newTraceparent();
}

// ── Integrations ───────────────────────────────────────────────────

let nativeConsoleError = null;

function installGlobalHandlers() {
  if (!g.addEventListener) return;

  g.addEventListener('error', (e) => safe(() => {
    if (!client) return;
    // Resource load errors (<img>, <script src>) are not ErrorEvents with a message; skip them.
    if (!e || (!e.error && !e.message)) return;
    const extra = { filename: e.filename, lineno: e.lineno, colno: e.colno };
    if (e.error) client.captureException(e.error, { mechanism: 'onerror', extra });
    // "Script error." means a cross-origin script threw; the browser hides the details.
    else client.captureMessage(e.message, { level: 'error', mechanism: 'onerror', extra });
  }));

  g.addEventListener('unhandledrejection', (e) => safe(() => {
    if (client) client.captureException(e && 'reason' in e ? e.reason : e, { mechanism: 'unhandledrejection' });
  }));
}

function installConsole() {
  const c = g.console;
  if (!c || typeof c.error !== 'function' || c.error.__tn) return;
  nativeConsoleError = c.error;
  const wrapped = function () {
    const args = Array.prototype.slice.call(arguments);
    safe(() => {
      if (!client || client._capturing || client.options.captureConsole === false) return;
      const err = args.find((a) => a instanceof Error);
      if (err) client.captureException(err, { mechanism: 'console' });
      else client.captureMessage(args.map(String).join(' '), { level: 'error', mechanism: 'console' });
    });
    return nativeConsoleError.apply(this, args); // the developer still sees their log
  };
  wrapped.__tn = true;
  c.error = wrapped;
}

function installFetch() {
  if (!nativeFetch || g.fetch.__tn) return;
  const wrapped = function (input, init) {
    let method = 'GET', url = '';
    safe(() => {
      url = typeof input === 'string' ? input : (input && (input.url || input.href)) || String(input);
      method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    });
    if (isOwnRequest(url)) return nativeFetch(input, init);

    // Phase 4: add a W3C traceparent header for the app's own backend.
    let trace = null;
    safe(() => {
      trace = traceFor(url);
      if (!trace || typeof Headers === 'undefined') { trace = null; return; }
      const headers = new Headers((init && init.headers) || (input && typeof input === 'object' && input.headers) || undefined);
      if (headers.has('traceparent')) { trace = null; return; } // the app set its own
      headers.set('traceparent', trace.header);
      init = Object.assign({}, init, { headers });
    });
    const traceId = trace ? trace.traceId : undefined;

    const startedAt = Date.now();
    return nativeFetch(input, init).then(
      (res) => { onRequestDone('fetch', method, url, res.status, startedAt, null, traceId); return res; },
      (err) => {
        const failure = err && err.name === 'AbortError' ? 'Request aborted or timed out' : 'Network error';
        onRequestDone('fetch', method, url, 0, startedAt, failure, traceId);
        throw err; // the app's own .catch() still runs
      }
    );
  };
  wrapped.__tn = true;
  g.fetch = wrapped;
}

function installXHR() {
  const X = g.XMLHttpRequest;
  if (!X || !X.prototype || X.prototype.open.__tn) return;
  const open = X.prototype.open, send = X.prototype.send;

  X.prototype.open = function (method, url) {
    safe(() => { this.__tnInfo = { method: String(method).toUpperCase(), url: String(url) }; });
    return open.apply(this, arguments);
  };
  X.prototype.open.__tn = true;

  X.prototype.send = function () {
    safe(() => {
      const info = this.__tnInfo;
      if (!info || this.__tnSkip || isOwnRequest(info.url)) return;
      const trace = traceFor(info.url);
      if (trace) {
        try { this.setRequestHeader('traceparent', trace.header); info.traceId = trace.traceId; } catch (_) { /* header not allowed: skip */ }
      }
      const startedAt = Date.now();
      let failure = null;
      this.addEventListener('timeout', () => { failure = 'Request timed out'; });
      this.addEventListener('error',   () => { failure = 'Network error'; });
      this.addEventListener('abort',   () => { failure = 'Request aborted'; });
      this.addEventListener('loadend', () => onRequestDone('xhr', info.method, info.url, this.status, startedAt, failure, info.traceId));
    });
    return send.apply(this, arguments);
  };
}

function installBreadcrumbs() {
  const doc = g.document;
  if (doc && doc.addEventListener) {
    // Capture phase, so clicks are recorded even if the app calls stopPropagation().
    doc.addEventListener('click', (e) => safe(() => crumb({ category: 'ui.click', message: describeElement(e.target) })), true);
  }

  let lastUrl = g.location ? g.location.href : '';
  const navigated = () => safe(() => {
    const to = g.location.href;
    if (to === lastUrl) return;
    crumb({ category: 'navigation', data: { from: shortUrl(lastUrl), to: shortUrl(to) } });
    lastUrl = to;
  });

  const h = g.history;
  if (h && typeof h.pushState === 'function' && !h.pushState.__tn) {
    ['pushState', 'replaceState'].forEach((name) => {
      const orig = h[name];
      h[name] = function () {
        const out = orig.apply(this, arguments);
        navigated();
        return out;
      };
      h[name].__tn = true;
    });
  }
  if (g.addEventListener) {
    g.addEventListener('popstate', navigated);
    g.addEventListener('hashchange', navigated);
  }
}

// ── Sessions (release health) ──────────────────────────────────────
//
// One session = one page load. We report state CHANGES only, each at most once:
//   started  when init() runs
//   errored  on the first error of any kind
//   crashed  on the first UNHANDLED error (window.onerror / unhandledrejection)
// The server sums them per release: crash-free sessions % = 1 − crashed / started.
// Needs `release` (sessions are meaningless without a version to compare).

let session = null;
let sessionTransport = null;

function sendSession(status) {
  safe(() => {
    if (!session || !sessionTransport) return;
    const o = client.options;
    const update = { sid: session.sid, status, release: o.release, timestamp: new Date().toISOString() };
    if (o.environment) update.environment = o.environment;
    // Only send the user hash when there is one (null would fail server validation)
    if (client.user && typeof client.user.id_hash === 'string') update.did = client.user.id_hash;
    sessionTransport.add(update);
  });
}

function startSession(options) {
  session = null;
  if (!options.release || options.autoSessionTracking === false) return;
  sessionTransport = new Transport(
    { send: (body) => platform.send(client.dsn.sessionsUrl, body), beacon: (body) => platform.beacon(client.dsn.sessionsUrl, body) },
    { envelopeKey: 'sessions', batchSize: 10, flushInterval: 1000 }
  );
  session = { sid: uuid4(), errored: false, crashed: false };
  sendSession('started');
  client.onCapture = (input) => {
    if (!session || (input.level !== 'error' && input.level !== 'fatal')) return;
    if (!session.errored) { session.errored = true; sendSession('errored'); }
    const unhandled = input.mechanism === 'onerror' || input.mechanism === 'unhandledrejection';
    if (unhandled && !session.crashed) { session.crashed = true; sendSession('crashed'); }
  };
}

function installUnloadFlush() {
  if (!g.addEventListener) return;
  // 'pagehide' + 'visibilitychange→hidden' are the events browsers reliably
  // fire when a tab is closed or backgrounded ('unload' is unreliable on mobile).
  const flush = () => safe(() => {
    if (client) client.transport.flushBeacon();
    if (sessionTransport) sessionTransport.flushBeacon();
  });
  g.addEventListener('pagehide', flush);
  if (g.document) g.document.addEventListener('visibilitychange', () => { if (g.document.visibilityState === 'hidden') flush(); });
}

// ── Public API ─────────────────────────────────────────────────────

/**
 * @param {import('../index').BrowserOptions} options
 * @returns {ErrorClient|null}
 */
function init(options) {
  try {
    client = new ErrorClient(options, platform);
  } catch (err) {
    // A bad DSN is reported once on the console but must not crash the page.
    if (g.console) (nativeConsoleError || g.console.error).call(g.console, err.message);
    client = null;
    return null;
  }
  if (!installed) {
    installed = true;
    safe(installConsole); // first, so platform.debug can use the original console.error
    const o = options || {};
    safe(installGlobalHandlers);
    if (o.autoCapture !== false) {
      safe(installFetch);
      safe(installXHR);
      safe(installBreadcrumbs);
    }
    safe(installUnloadFlush);
  }
  safe(() => startSession(options || {}));
  return client;
}

module.exports = {
  init,
  captureException: (err, ctx) => (client ? client.captureException(err, ctx) : undefined),
  captureMessage:   (msg, lvl) => (client ? client.captureMessage(msg, lvl) : undefined),
  setUser:          (user) => { if (client) client.setUser(user); },
  setTag:           (k, v) => { if (client) client.setTag(k, v); },
  addBreadcrumb:    (c) => crumb(c),
  flush:            () => (client ? client.flush() : Promise.resolve()),
  getClient:        () => client,
  SDK_VERSION:      VERSION,
  _parseUserAgent:  parseUserAgent, // exported for tests
};
