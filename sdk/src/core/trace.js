'use strict';

/**
 * W3C Trace Context (https://www.w3.org/TR/trace-context/)
 *
 *   traceparent: 00-<trace-id 32 hex>-<parent-id 16 hex>-<flags 2 hex>
 *   example:     00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
 *
 * The browser SDK adds this header to its own app's API calls. The Node SDK
 * on the server reads it and stamps the same trace id on every log and error
 * of that request. TraceNest can then show "this frontend error" next to
 * "these backend logs" for the exact same request.
 */

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  const c = typeof crypto !== 'undefined' ? crypto : null;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < bytes; i++) b[i] = (Math.random() * 256) | 0;
  // All-zero ids are invalid per the spec; astronomically unlikely, but cheap to rule out.
  if (b.every((x) => x === 0)) b[bytes - 1] = 1;
  return Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
}

/** A new trace (no parent), for an outgoing request. */
function newTraceparent() {
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  return { traceId, spanId, header: `00-${traceId}-${spanId}-01` };
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** Parses an incoming header; returns null when missing or invalid (then start a new trace). */
function parseTraceparent(header) {
  const m = typeof header === 'string' && header.trim().toLowerCase().match(TRACEPARENT);
  if (!m || m[1] === 'ff' || /^0+$/.test(m[2]) || /^0+$/.test(m[3])) return null;
  return { traceId: m[2], parentSpanId: m[3], sampled: (parseInt(m[4], 16) & 1) === 1 };
}

/**
 * Should this outgoing URL get a traceparent header?
 * Only URLs matching tracePropagationTargets: sending the header to a third
 * party leaks nothing secret, but it makes CORS requests "non-simple", so a
 * server that doesn't allow the header would fail the preflight and break
 * the app's request. Hence opt-in per target.
 *
 *   string → matches if the absolute URL contains it ('https://api.shop.com', '/api/')
 *   RegExp → tested against the absolute URL
 */
function shouldPropagate(url, targets, baseHref) {
  if (!targets || !targets.length || !url) return false;
  let abs = String(url);
  try { abs = new URL(String(url), baseHref).href; } catch (_) { /* keep raw */ }
  return targets.some((t) => (t instanceof RegExp ? t.test(abs) : typeof t === 'string' && t && abs.indexOf(t) !== -1));
}

module.exports = { newTraceparent, parseTraceparent, shouldPropagate, randomHex };
