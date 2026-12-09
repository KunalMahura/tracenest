'use strict';

/**
 * Storage interface for error monitoring (projects lookups, issues, events,
 * source maps).
 *
 * Why an interface? Controllers and the worker call `getStore().recordEvent(...)`
 * and never touch Mongoose directly, so:
 *   - unit tests run against the in-memory store (no database needed),
 *   - swapping MongoDB for Postgres later means writing one new file.
 *
 * Selected with STORAGE=mongo (default) or STORAGE=memory.
 *
 * Every store implements:
 *   getProjectForIngest(projectId, publicKey)   → project | null
 *   getOwnedProject(projectId, userId)          → project | null
 *   recordEvent(projectId, event, group)        → { issue, isNew, isRegression }
 *   listIssues(projectId, opts)                 → { issues, total }
 *   getIssue(projectId, issueId)                → issue | null
 *   updateIssue(projectId, issueId, patch)      → issue | null
 *   listEvents(projectId, issueId, opts)        → events[]
 *   getEvent(projectId, eventId)                → event | null
 *   saveSourceMap(doc) / findSourceMap(projectId, release, files[]) / listSourceMaps(projectId, release)
 * (later phases add a few more; see each store file.)
 */

const env = require('../config/env');

let store = null;

function getStore() {
  if (!store) {
    store = env.STORAGE === 'memory'
      ? require('./memoryStore').createMemoryStore()
      : require('./mongoStore').createMongoStore();
  }
  return store;
}

/** Tests only: replace the store (e.g. a fresh memory store per test file). */
function setStore(s) {
  store = s;
}

/** Shared helper: escape user input before using it inside a RegExp. */
function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { getStore, setStore, escapeRegex };
