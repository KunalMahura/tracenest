'use strict';

/**
 * PII scrubbing (server copy of sdk/src/core/scrub.js).
 *
 * The SDK scrubs before sending; the server scrubs AGAIN because not every
 * client is our SDK (curl, old SDK versions, third-party senders). Kept as a
 * copy, not a shared import, because the server and SDK are built and deployed
 * separately (the server Docker image does not contain ../sdk).
 *
 * Two layers:
 *   1. Key-based:   any object key that looks sensitive (password, token, auth,
 *                   cookie, ...) has its value replaced, whatever the value is.
 *   2. Value-based: every string is scanned for emails, bearer tokens, JWTs,
 *                   TraceNest secret keys and secrets in URL query strings.
 *
 * The server scrubs again in Phase 2. Doing it here too means raw PII never
 * crosses the network, which is the stronger privacy guarantee.
 */

const FILTERED = '[Filtered]';

// Keys whose VALUES are always removed. Matches header names too (authorization, cookie, x-api-key).
const SENSITIVE_KEY = /pass(word|wd)?|pwd|secret|token|api[-_]?key|auth|cookie|session|csrf|xsrf|credential|private[-_]?key/i;

// Query-string parameters whose values are removed (?token=abc → ?token=[Filtered]).
const SECRET_PARAM = /([?&#](?:[\w-]*(?:token|key|secret|password|passwd|pwd|auth|session|sig|signature|code|credential)[\w-]*))=([^&#\s"']*)/gi;

const EMAIL  = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT    = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
const TN_KEY = /\btn_[a-f0-9]{16,}/gi;

const MAX_DEPTH  = 6;
const MAX_ARRAY  = 50;
const MAX_STRING = 10000;

/** Scrubs secrets out of one string. Order matters: URLs first so the email regex can't eat "user@host" in DSNs. */
function scrubString(s) {
  if (typeof s !== 'string' || s.length === 0) return s;
  if (s.length > MAX_STRING) s = s.slice(0, MAX_STRING) + '…';
  return s
    .replace(SECRET_PARAM, '$1=' + FILTERED)
    .replace(BEARER, '$1 ' + FILTERED)
    .replace(JWT, FILTERED)
    .replace(TN_KEY, FILTERED)
    .replace(EMAIL, '[email]');
}

/**
 * Returns a scrubbed deep copy. Never mutates the input, and is safe on
 * circular structures (they become "[Circular]").
 */
function scrub(value, depth, seen) {
  depth = depth || 0;
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' ? undefined : value;
  }
  if (depth >= MAX_DEPTH) return '[MaxDepth]';
  seen = seen || [];
  if (seen.indexOf(value) !== -1) return '[Circular]';
  seen.push(value);

  let out;
  if (Array.isArray(value)) {
    out = value.slice(0, MAX_ARRAY).map((v) => scrub(v, depth + 1, seen));
  } else {
    out = {};
    for (const key of Object.keys(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? FILTERED : scrub(value[key], depth + 1, seen);
    }
  }
  seen.pop();
  return out;
}

module.exports = { scrub, scrubString, FILTERED };
