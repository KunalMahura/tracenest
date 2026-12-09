'use strict';

/**
 * Source maps: minified position → original file/line/column (+ code context).
 *
 * Upload (CI step, after `vite build`):
 *   node scripts/upload-sourcemaps.js --release 1.4.0 --dir dist
 * Each map is stored under the path of the minified file it belongs to,
 * e.g. "assets/index-3f9a.js". When an event arrives with a frame at
 *   https://shop.com/assets/index-3f9a.js:1:48213
 * we look up (project, release, "assets/index-3f9a.js") and ask the map
 * where line 1 col 48213 came from.
 *
 * Uses Mozilla's `source-map` library. Parsed maps are cached (LRU, 20 maps)
 * because parsing a large map takes far longer than a lookup.
 */

const zlib = require('zlib');
const { promisify } = require('util');
const { SourceMapConsumer } = require('source-map');
const { getStore } = require('../storage');
const logger = require('../utils/logger');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const MAX_MAP_BYTES = 20 * 1024 * 1024;
const CACHE_SIZE = 20;
const MISS_TTL_MS = 60 * 1000;   // remember "no map uploaded" for a minute
const CONTEXT_LINES = 3;         // lines of original code shown above/below

// ── Upload ─────────────────────────────────────────────────────────

/** "https://cdn.x.com/assets/app.js.map?v=1" → "assets/app.js" */
function normalizeMapKey(file) {
  return String(file || '')
    .replace(/^[a-z]+:\/\/[^/]+/i, '')
    .replace(/[?#].*$/, '')
    .replace(/^\/+/, '')
    .replace(/\.map$/, '');
}

/**
 * Validates and stores one source map.
 * @param {object} p  { projectId, release, file, map } — map: JSON string or object
 */
async function saveSourceMap({ projectId, release, file, map }) {
  const raw = typeof map === 'string' ? map : JSON.stringify(map);
  if (Buffer.byteLength(raw) > MAX_MAP_BYTES) throw httpError(413, 'Source map larger than 20 MB');

  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { throw httpError(400, 'Source map is not valid JSON'); }
  if (parsed.version !== 3 || typeof parsed.mappings !== 'string') {
    throw httpError(400, 'Not a version 3 source map (missing "version": 3 or "mappings")');
  }
  const key = normalizeMapKey(file);
  if (!key) throw httpError(400, 'file is required');

  const doc = await getStore().saveSourceMap({ projectId, release, file: key, gz: await gzip(raw), size: Buffer.byteLength(raw) });
  invalidate(projectId, release, key);
  return doc;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// ── Resolution ─────────────────────────────────────────────────────

const cache = new Map(); // `${projectId}|${release}|${file}` → { consumer } | { miss: expiresAt }

function invalidate(projectId, release, file) {
  const k = `${projectId}|${release}|${file}`;
  const hit = cache.get(k);
  if (hit && hit.consumer) hit.consumer.destroy();
  cache.delete(k);
}

/** Candidate keys for a frame's file: full path first, then the bare file name. */
function candidatesFor(file) {
  const key = normalizeMapKey(String(file).replace(/^file:\/\//, ''));
  const base = key.split('/').pop();
  return base && base !== key ? [key, base] : [key];
}

async function getConsumer(projectId, release, file) {
  const keys = candidatesFor(file);
  const k = `${projectId}|${release}|${keys[0]}`;
  const hit = cache.get(k);
  if (hit) {
    if (hit.consumer) { cache.delete(k); cache.set(k, hit); return hit.consumer; } // LRU: move to newest
    if (hit.miss > Date.now()) return null;
  }

  const doc = await getStore().findSourceMap(projectId, release, keys);
  if (!doc) { cache.set(k, { miss: Date.now() + MISS_TTL_MS }); return null; }

  // MongoDB returns a BSON Binary (bytes in .buffer); the memory store a Buffer.
  // Careful: a Buffer's own .buffer is the shared ArrayBuffer POOL, not its bytes.
  const bytes = Buffer.isBuffer(doc.gz) ? doc.gz : Buffer.from(doc.gz.buffer);
  const raw = (await gunzip(bytes)).toString('utf8');
  const consumer = await new SourceMapConsumer(JSON.parse(raw));
  cache.set(k, { consumer });
  while (cache.size > CACHE_SIZE) {
    const [oldest, v] = cache.entries().next().value;
    if (v.consumer) v.consumer.destroy(); // frees the WebAssembly memory
    cache.delete(oldest);
  }
  return consumer;
}

/**
 * Adds `original` to every frame we have a map for. Never throws: a broken
 * map must not stop the event from being stored.
 */
async function resolveFrames(projectId, release, frames) {
  if (!release || !frames || !frames.length) return frames;
  for (const f of frames) {
    if (!f.file || !/\.(m?js|cjs)$/.test(normalizeMapKey(f.file)) || !f.line) continue;
    try {
      const consumer = await getConsumer(projectId, release, f.file);
      if (!consumer) continue;
      // Stack traces use 1-based columns; source-map expects 0-based.
      const pos = consumer.originalPositionFor({ line: f.line, column: Math.max(0, (f.column || 1) - 1) });
      if (!pos || !pos.source) continue;
      f.original = { source: pos.source, line: pos.line, column: (pos.column || 0) + 1, name: pos.name || undefined };
      const content = consumer.sourceContentFor(pos.source, true);
      if (content) {
        const lines = content.split('\n');
        const start = Math.max(0, pos.line - 1 - CONTEXT_LINES);
        f.original.firstLine = start + 1;
        f.original.lines = lines.slice(start, pos.line + CONTEXT_LINES).map((l) => l.slice(0, 300));
      }
      // Frames from bundled node_modules are not the app's code, even though the bundle file is.
      if (/node_modules\//.test(pos.source)) f.inApp = false;
    } catch (err) {
      logger.warn(`[sourcemaps] could not resolve ${f.file}: ${err.message}`);
    }
  }
  return frames;
}

module.exports = { saveSourceMap, resolveFrames, normalizeMapKey, MAX_MAP_BYTES, _cache: cache };
