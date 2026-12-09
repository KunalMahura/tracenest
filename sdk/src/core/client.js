'use strict';

const { parseDsn } = require('./dsn');
const { scrub, scrubString } = require('./scrub');
const { uuid4, Breadcrumbs, toErrorInfo } = require('./util');
const { Transport } = require('./transport');

const VERSION = '1.2.0';
const LEVELS = ['debug', 'info', 'warning', 'error', 'fatal'];

/**
 * ErrorClient: the platform-neutral part of error monitoring.
 *
 * Pipeline for every captured error/message:
 *   build event → sample → scrub PII → beforeSend hook → transport queue
 *
 * The browser and Node entry points create one of these and pass a `platform`
 * object with the things that differ per runtime: how to send, how to hash,
 * and what context (browser/OS/URL) to attach.
 */
class ErrorClient {
  /**
   * @param {object} options  user options from init()
   * @param {{ name: string, send: Function, beacon?: Function, hash: Function, context: Function, debug?: Function }} platform
   */
  constructor(options, platform) {
    const o = options || {};
    this.options = o;
    this.platform = platform;
    this.enabled = o.enabled !== false;
    this.dsn = parseDsn(o.dsn); // throws on a bad DSN, which is a setup error the developer should see
    this.sampleRate = typeof o.sampleRate === 'number' ? Math.max(0, Math.min(1, o.sampleRate)) : 1;
    this.breadcrumbs = new Breadcrumbs(o.maxBreadcrumbs || 20);
    this.user = null;
    this.tags = {};
    this._capturing = false; // re-entrancy guard (e.g. console.error inside beforeSend)
    this.transport = new Transport(
      { send: (body) => platform.send(this.dsn.ingestUrl, body), beacon: platform.beacon && ((body) => platform.beacon(this.dsn.ingestUrl, body)), onDebug: o.debug ? platform.debug : null },
      o.transport
    );
  }

  /** @returns {string|undefined} the event_id, or undefined if nothing was queued */
  captureException(err, ctx) {
    const info = toErrorInfo(err);
    return this._capture(Object.assign({ level: 'error', message: info.type + ': ' + info.message, type: info.type, stack: info.stack }, ctx));
  }

  captureMessage(message, levelOrCtx) {
    const ctx = typeof levelOrCtx === 'string' ? { level: levelOrCtx } : (levelOrCtx || {});
    return this._capture(Object.assign({ level: 'info', message: String(message) }, ctx));
  }

  /**
   * Associates later events with a user. Only a salted SHA-256 hash of the id is
   * kept (the raw id, email, username and IP are never sent). Salting with the
   * project id stops hashes from being joined across different projects.
   */
  setUser(user) {
    if (!user || user.id == null) { this.user = null; return; }
    const segment = user.segment;
    try {
      const h = this.platform.hash(this.dsn.projectId + ':' + String(user.id));
      if (h && typeof h.then === 'function') {
        this.user = { segment }; // hash is async in browsers; attach once ready
        h.then((id) => { this.user = { id_hash: id, segment }; }, () => {});
      } else {
        this.user = { id_hash: h, segment };
      }
    } catch (_) { this.user = null; }
  }

  setTag(key, value) { this.tags[key] = String(value); }

  addBreadcrumb(crumb) {
    try { this.breadcrumbs.add(crumb); } catch (_) { /* never throw */ }
  }

  flush() { return this.transport.flush(); }

  _capture(input) {
    if (!this.enabled || this._capturing) return undefined;
    this._capturing = true;
    try {
      // Session health sees EVERY error, before sampling, so crash-free % stays accurate.
      if (this.onCapture) { try { this.onCapture(input); } catch (_) { /* ignore */ } }
      if (Math.random() >= this.sampleRate) return undefined;

      const ctx = this.platform.context() || {};
      let event = {
        event_id:    uuid4(),
        timestamp:   new Date().toISOString(),
        platform:    this.platform.name,
        level:       LEVELS.indexOf(input.level) !== -1 ? input.level : (input.level === 'warn' ? 'warning' : 'error'),
        message:     scrubString(String(input.message || '').slice(0, 5000)) || 'No message',
        type:        input.type,
        stack:       input.stack ? scrubString(input.stack) : undefined,
        mechanism:   input.mechanism || 'manual', // how it was caught: onerror, unhandledrejection, fetch, ...
        url:         ctx.url ? scrubString(ctx.url) : undefined,
        release:     this.options.release,
        environment: this.options.environment,
        user:        this.user || undefined,
        context:     scrub(ctx.runtime || {}),
        tags:        scrub(Object.assign({}, this.tags, input.tags)),
        extra:       input.extra ? scrub(input.extra) : undefined,
        breadcrumbs: scrub(this.breadcrumbs.snapshot()),
        fingerprint: Array.isArray(input.fingerprint) ? input.fingerprint.map(String) : undefined,
        // W3C trace id: from the failed request itself, or (Node) the request being handled
        trace_id:    input.trace_id || (this.platform.currentTraceId ? this.platform.currentTraceId() : undefined),
        sdk:         { name: 'tracenest.' + this.platform.name, version: VERSION },
      };

      if (typeof this.options.beforeSend === 'function') {
        try { event = this.options.beforeSend(event); }
        catch (_) { /* a buggy hook must not lose the event */ }
        if (!event) return undefined; // hook dropped it on purpose
      }

      this.transport.add(event);
      return event.event_id;
    } catch (err) {
      if (this.options.debug && this.platform.debug) this.platform.debug('capture failed: ' + (err && err.message));
      return undefined;
    } finally {
      this._capturing = false;
    }
  }
}

module.exports = { ErrorClient, VERSION };
