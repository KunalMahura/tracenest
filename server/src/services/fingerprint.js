'use strict';

/**
 * Fingerprinting: deciding which events are "the same bug".
 *
 * Every event gets a fingerprint (a SHA-1 hash). Events with the same
 * fingerprint are grouped into one Issue. The goal is:
 *   - the same bug hit by 10,000 users  → ONE issue (not 10,000)
 *   - two different bugs                → TWO issues
 *
 * fingerprint = sha1( type | normalized message | top 3 in-app frames )
 *
 * Why normalize the message? "Order 1234 not found" and "Order 5678 not found"
 * are the same bug with different data. We replace the variable parts
 * (numbers, UUIDs, URLs, emails, long hex ids) with placeholders.
 *
 * Why only IN-APP frames? Frames inside node_modules or the browser are the
 * same for many unrelated bugs; the app's own code is what identifies the bug.
 *
 * Why file + function and not line numbers? Line numbers move every time
 * someone edits the file above the bug, which would split one bug into a new
 * issue per release. (Line is only used when the function has no name.)
 *
 * Override: the SDK may send `fingerprint: [...]` to group manually, e.g.
 * ['payment-timeout'] merges every payment timeout into one issue. The special
 * value '{{ default }}' expands to the automatic fingerprint, so
 * ['{{ default }}', tenantId] splits the default grouping per tenant.
 */

const crypto = require('crypto');

const MAX_FRAMES = 50;
const TOP_FRAMES = 3;

// ── Stack parsing ──────────────────────────────────────────────────

// V8 (Chrome, Edge, Node):  "    at fnName (file:line:col)"  or  "    at file:line:col"
const V8_FRAME = /^\s*at (?:async )?(?:(.+?) \()?(?:async )?(.+?):(\d+):(\d+)\)?\s*$/;
// Firefox / Safari:         "fnName@file:line:col"  or  "@file:line:col"
const GECKO_FRAME = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/;

/**
 * Parses a raw stack string into frames, innermost (where it threw) first.
 * @returns {{ function: string, file: string, line: number, column: number, inApp: boolean }[]}
 */
function parseStack(stack) {
  if (!stack || typeof stack !== 'string') return [];
  const frames = [];
  for (const raw of stack.split('\n')) {
    const m = raw.match(V8_FRAME) || raw.match(GECKO_FRAME);
    if (!m) continue;
    const file = m[2];
    frames.push({
      function: (m[1] || '').trim() || '?',
      file,
      line: Number(m[3]),
      column: Number(m[4]),
      inApp: isInApp(file),
    });
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames;
}

/** Is this frame the application's own code (vs a library, the runtime, or an extension)? */
function isInApp(file) {
  if (!file) return false;
  return !(
    /node_modules|bower_components/.test(file) ||
    /^(node:|internal\/|native|<anonymous>)/.test(file) ||
    /^(chrome|moz|safari(-web)?)-extension:/.test(file) ||
    /tracenest(\.min)?\.js|@tracenest\/sdk/.test(file) // our own SDK
  );
}

/**
 * Makes file paths comparable across deployments:
 *   https://shop.com/assets/index-3f9a2c1b.js?v=2  →  /assets/index.js
 * - drop origin (staging vs production host)      - drop query/hash
 * - drop bundler content hashes (change every deploy, would split issues)
 */
function normalizeFile(file) {
  return String(file)
    .replace(/^[a-z]+:\/\/[^/]+/i, '')
    .replace(/[?#].*$/, '')
    .replace(/[.-][0-9a-f]{6,}(?=\.(m?js|cjs|ts)$)/i, '')
    .replace(/^.*\/node_modules\//, 'node_modules/');
}

// ── Message normalization ──────────────────────────────────────────

/**
 * "Order 1234 for kunal@x.com failed at https://api.x.com/v1/o/9"
 *   → "Order <n> for <email> failed at <url>"
 * The 3-digit status in "HTTP 500: ..." is kept, so a 404 and a 500 on the
 * same endpoint stay separate issues.
 */
function normalizeMessage(message) {
  let s = String(message || '');
  const http = s.match(/^HTTP (\d{3}): /);
  if (http) s = s.slice(http[0].length);
  s = s
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>)]+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')           // Mongo ObjectIds, hashes
    .replace(/(^|[^A-Za-z])-?\d+(\.\d+)?/g, '$1<n>')    // numbers, incl. inside paths like /orders/42
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  return http ? `HTTP ${http[1]}: ${s}` : s;
}

// ── Fingerprint ────────────────────────────────────────────────────

function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex');
}

/** Frames used for grouping: prefer source-mapped positions when we have them. */
function frameKey(f) {
  const file = normalizeFile(f.original ? f.original.source : f.file);
  const fn = (f.original && f.original.name) || f.function;
  return fn && fn !== '?' ? `${file}:${fn}` : `${file}:${f.original ? f.original.line : f.line}`;
}

/**
 * @param {{ type?: string, message: string, frames?: object[], fingerprint?: string[] }} event
 * @returns {{ fingerprint: string, title: string, culprit: string }}
 */
function computeFingerprint(event) {
  const frames = event.frames || [];
  const inApp = frames.filter((f) => f.inApp).slice(0, TOP_FRAMES);
  const type = event.type || 'Error';

  const defaultParts = [type, normalizeMessage(stripTypePrefix(event.message, type)), ...inApp.map(frameKey)];

  let parts = defaultParts;
  if (Array.isArray(event.fingerprint) && event.fingerprint.length) {
    parts = ['custom'];
    for (const p of event.fingerprint) {
      if (p === '{{ default }}' || p === '{{default}}') parts.push(...defaultParts);
      else parts.push(String(p));
    }
  }

  const top = inApp[0] || frames[0];
  return {
    fingerprint: sha1(parts.join('|')),
    title: String(event.message || type).slice(0, 300),
    culprit: top ? `${(top.original && top.original.name) || top.function} (${normalizeFile(top.original ? top.original.source : top.file)})` : '',
  };
}

/** "TypeError: x is undefined" → "x is undefined" (the type is already its own fingerprint part). */
function stripTypePrefix(message, type) {
  const m = String(message || '');
  return m.startsWith(type + ': ') ? m.slice(type.length + 2) : m;
}

module.exports = { parseStack, isInApp, normalizeFile, normalizeMessage, computeFingerprint };
