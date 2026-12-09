'use strict';

/**
 * DSN = "Data Source Name": one string that tells the SDK where to send
 * events and which project they belong to.
 *
 *   https://<publicKey>@api.example.com/<projectId>
 *
 * The public key is NOT a secret. It ships inside browser bundles, so it can
 * only *submit* events to one project. The server protects it with a
 * per-project allowed-origins list, rate limit and quota (Phase 2).
 * The secret `tn_…` API key stays server-side and keeps working for logs.
 *
 * @param {string} dsn
 * @returns {{ publicKey: string, projectId: string, origin: string, ingestUrl: string }}
 */
function parseDsn(dsn) {
  let url;
  try {
    url = new URL(String(dsn));
  } catch (_) {
    throw new Error('[TraceNest] invalid dsn: ' + dsn);
  }
  const publicKey = decodeURIComponent(url.username || '');
  // Allows a path prefix, e.g. https://key@host/tracenest-api/<projectId>
  const parts = url.pathname.split('/').filter(Boolean);
  const projectId = parts.pop();
  if (!publicKey || !projectId || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new Error('[TraceNest] dsn must look like https://<publicKey>@host/<projectId>');
  }
  const base = url.protocol + '//' + url.host + (parts.length ? '/' + parts.join('/') : '');
  return {
    publicKey,
    projectId,
    origin: url.protocol + '//' + url.host,
    // The key goes in the query string (not a header) because navigator.sendBeacon
    // cannot set headers. It is public, so that is safe.
    ingestUrl: base + '/api/ingest/events?project=' + encodeURIComponent(projectId) +
               '&key=' + encodeURIComponent(publicKey),
    sessionsUrl: base + '/api/ingest/sessions?project=' + encodeURIComponent(projectId) +
               '&key=' + encodeURIComponent(publicKey),
  };
}

module.exports = { parseDsn };
