'use strict';

const Project = require('../models/Project');
const env = require('../config/env');
const { getStore } = require('../storage');

/**
 * Authenticates error-event ingestion with the PUBLIC key from the DSN.
 *
 *   POST /api/ingest/events?project=<projectId>&key=<publicKey>
 *
 * The key is in the query string because browsers' navigator.sendBeacon
 * cannot set custom headers. (An X-TraceNest-Key header is accepted too.)
 *
 * Then checks the browser's Origin header against the project's allowed
 * origins, so another website can't spam your project with a copied DSN.
 *
 * Lookups are cached for 30 s: ingestion is the hottest path in the system and
 * the project record almost never changes. Trade-off: a rotated key or edited
 * origin list takes up to 30 s to apply.
 */

const CACHE_TTL_MS = 30 * 1000;
const cache = new Map(); // `${projectId}|${key}` → { project, expires }

async function lookup(projectId, key) {
  const k = `${projectId}|${key}`;
  const hit = cache.get(k);
  if (hit && hit.expires > Date.now()) return hit.project;
  const project = await getStore().getProjectForIngest(projectId, key);
  cache.set(k, { project, expires: Date.now() + CACHE_TTL_MS });
  if (cache.size > 5000) cache.delete(cache.keys().next().value); // bound memory
  return project;
}

async function publicKeyMiddleware(req, res, next) {
  const projectId = req.query.project;
  const key = req.query.key || req.get('X-TraceNest-Key');
  if (!projectId || !key) {
    return res.status(401).json({ success: false, error: 'Missing project or key (use the DSN from your project settings)' });
  }
  try {
    const project = await lookup(String(projectId), String(key));
    if (!project) return res.status(401).json({ success: false, error: 'Invalid DSN (unknown project or public key)' });

    const origin = req.get('Origin');
    // TraceNest's own dashboard (its Bug Lab demo page) may always send to the
    // signed-in owner's projects; every other site must be in allowedOrigins.
    const isOwnDashboard = origin && env.CORS_ORIGINS.includes(String(origin).replace(/\/$/, ''));
    if (!isOwnDashboard && !Project.isOriginAllowed(project.allowedOrigins, origin)) {
      return res.status(403).json({ success: false, error: `Origin ${origin} is not allowed for this project` });
    }
    req.project = project;
    next();
  } catch (err) {
    next(err);
  }
}

/** Tests / key rotation: forget cached lookups. */
publicKeyMiddleware.clearCache = () => cache.clear();

module.exports = publicKeyMiddleware;
