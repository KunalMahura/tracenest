'use strict';

/** Small helpers shared by the browser and Node entry points. */

/** RFC 4122 v4 UUID. Uses the platform CSPRNG when it exists. */
function uuid4() {
  const c = typeof crypto !== 'undefined' ? crypto : null;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = (Math.random() * 256) | 0; // last-resort fallback (old browsers)
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 10xx
  const h = Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
}

/**
 * Fixed-size ring of breadcrumbs (the trail of what happened before an error).
 * Once full, the oldest entry is dropped, so memory use is constant.
 */
class Breadcrumbs {
  constructor(max) {
    this.max = max || 20;
    this.items = [];
  }
  add(crumb) {
    this.items.push(Object.assign({ timestamp: new Date().toISOString() }, crumb));
    if (this.items.length > this.max) this.items.shift();
  }
  snapshot() {
    return this.items.slice();
  }
  clear() {
    this.items = [];
  }
}

/** Normalises anything that was thrown into { type, message, stack }. */
function toErrorInfo(err) {
  if (err && typeof err === 'object' && (err instanceof Error || ('message' in err && 'stack' in err))) {
    return { type: err.name || 'Error', message: String(err.message), stack: err.stack ? String(err.stack) : undefined };
  }
  let msg;
  try { msg = typeof err === 'string' ? err : JSON.stringify(err); } catch (_) { msg = String(err); }
  return { type: 'Error', message: 'Non-Error thrown: ' + msg, stack: undefined };
}

module.exports = { uuid4, Breadcrumbs, toErrorInfo };
