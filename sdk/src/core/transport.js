'use strict';

/**
 * Transport: queues events and sends them in small batches.
 *
 * Platform-specific sending is injected as `send(body) → Promise<{ status, retryAfter? }>`,
 * so this file has no browser or Node code in it and can be unit-tested with a fake.
 *
 * Delivery rules:
 *   - Batch up to `batchSize` events, flushed every `flushInterval` ms or when the batch is full.
 *   - 2xx            → done.
 *   - 429 / 5xx / network error → put the batch back and retry with exponential
 *                      backoff (1s, 2s, 4s … capped at 60s), honouring Retry-After.
 *   - other 4xx      → drop (bad key, payload rejected); retrying would never succeed.
 *   - Queue is capped at `maxQueue`; the oldest events are dropped beyond that,
 *     so an outage can never grow the host app's memory without limit.
 *   - Never throws or rejects.
 */

// envelopeKey: the body is { [envelopeKey]: [...] } ("events", or "sessions" for release health)
const DEFAULTS = { batchSize: 20, flushInterval: 2000, maxQueue: 100, maxBackoff: 60000, baseBackoff: 1000, envelopeKey: 'events' };

class Transport {
  /**
   * @param {{ send: Function, beacon?: Function, setTimer?: Function, clearTimer?: Function, onDebug?: Function }} platform
   * @param {object} [opts]
   */
  constructor(platform, opts) {
    this.o = Object.assign({}, DEFAULTS, opts || {});
    this.p = platform;
    this.queue = [];
    this.inflight = null;
    this.failures = 0;       // consecutive failures → backoff exponent
    this.blockedUntil = 0;   // no sends before this time (backoff / Retry-After)
    this.dropped = 0;
    this.timer = null;
  }

  add(event) {
    this.queue.push(event);
    if (this.queue.length > this.o.maxQueue) {
      this.dropped += this.queue.length - this.o.maxQueue;
      this.queue.splice(0, this.queue.length - this.o.maxQueue);
    }
    if (this.queue.length >= this.o.batchSize) this.flush();
    else this._schedule(this.o.flushInterval);
  }

  _schedule(ms) {
    if (this.timer) return;
    const set = this.p.setTimer || setTimeout;
    this.timer = set(() => { this.timer = null; this.flush(); }, ms);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref(); // never keep Node alive
  }

  /** Sends one batch now (if allowed). Resolves when it settles; never rejects. */
  flush() {
    if (this.inflight) return this.inflight;
    if (this.queue.length === 0) return Promise.resolve();
    const wait = this.blockedUntil - Date.now();
    if (wait > 0) { this._schedule(wait); return Promise.resolve(); }

    const batch = this.queue.splice(0, this.o.batchSize);
    let p;
    try { p = Promise.resolve(this.p.send(JSON.stringify({ [this.o.envelopeKey]: batch }))); }
    catch (err) { p = Promise.reject(err); }

    this.inflight = p
      .then((res) => this._handle(batch, res && res.status, res && res.retryAfter))
      .catch(() => this._handle(batch, 0)) // network error
      .then(() => {
        this.inflight = null;
        if (this.queue.length) this._schedule(Math.max(0, this.blockedUntil - Date.now()) || this.o.flushInterval);
      });
    return this.inflight;
  }

  _handle(batch, status, retryAfterSec) {
    if (status >= 200 && status < 300) { this.failures = 0; return; }
    const retryable = status === 0 || status === 429 || status >= 500;
    if (!retryable) { this.dropped += batch.length; this._dbg('dropped batch, HTTP ' + status); return; }

    this.queue = batch.concat(this.queue).slice(-this.o.maxQueue);
    this.failures++;
    const backoff = Math.min(this.o.maxBackoff, this.o.baseBackoff * Math.pow(2, this.failures - 1));
    const delay = retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, this.o.maxBackoff) : backoff;
    this.blockedUntil = Date.now() + delay;
    this._dbg('send failed (HTTP ' + status + '), retrying in ' + delay + 'ms');
  }

  /**
   * Page is unloading: hand everything to navigator.sendBeacon, which the browser
   * delivers even after the page is gone. Fire-and-forget (no retry possible).
   */
  flushBeacon() {
    if (!this.p.beacon || this.queue.length === 0) return;
    while (this.queue.length) {
      const batch = this.queue.splice(0, this.o.batchSize);
      try { this.p.beacon(JSON.stringify({ [this.o.envelopeKey]: batch })); } catch (_) { /* nothing we can do */ }
    }
  }

  _dbg(msg) { if (this.p.onDebug) this.p.onDebug(msg); }
}

module.exports = { Transport };
