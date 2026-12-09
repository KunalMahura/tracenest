'use strict';

/**
 * safeFetch: outgoing HTTP for user-supplied URLs (alert webhooks), with SSRF
 * protection.
 *
 * SSRF ("server-side request forgery"): a user enters a webhook URL like
 * http://169.254.169.254/latest/meta-data/ (cloud credentials) or
 * http://localhost:6379 (our Redis). Without checks, OUR server would make
 * that request from inside our network. Defences, in order:
 *
 *   1. Only http: / https:, no "user:pass@" in the URL.
 *   2. Resolve the hostname ourselves and reject private, loopback,
 *      link-local, CGNAT, multicast and reserved ranges (IPv4 and IPv6,
 *      including IPv4-mapped IPv6 like ::ffff:127.0.0.1).
 *   3. Connect to the exact IP we checked (custom `lookup`), so a second DNS
 *      answer can't swap in a private IP between check and connect
 *      ("DNS rebinding"). TLS still verifies the certificate for the hostname.
 *   4. Never follow redirects (a public URL could 302 to an internal one).
 *   5. Timeout (5 s default) and a 64 KB cap on the response body.
 */

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

const MAX_RESPONSE_BYTES = 64 * 1024;

// ── IP classification ──────────────────────────────────────────────

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

const V4_BLOCKED = [
  ['0.0.0.0', 8],       // "this network"
  ['10.0.0.0', 8],      // private
  ['100.64.0.0', 10],   // carrier-grade NAT
  ['127.0.0.0', 8],     // loopback
  ['169.254.0.0', 16],  // link-local (cloud metadata lives at 169.254.169.254)
  ['172.16.0.0', 12],   // private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // documentation
  ['192.168.0.0', 16],  // private
  ['198.18.0.0', 15],   // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24],  // documentation
  ['224.0.0.0', 4],     // multicast
  ['240.0.0.0', 4],     // reserved + broadcast
].map(([base, bits]) => [ipv4ToInt(base), bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0]);

function isBlockedV4(ip) {
  const n = ipv4ToInt(ip);
  return V4_BLOCKED.some(([base, mask]) => (n & mask) === (base & mask));
}

/** Expands an IPv6 address to 8 numeric groups. */
function v6Groups(ip) {
  let s = ip.toLowerCase().split('%')[0];
  // trailing dotted IPv4 (::ffff:1.2.3.4) → two hex groups
  const m = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const n = ipv4ToInt(m[1]);
    s = s.slice(0, -m[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const fill = tail !== undefined ? Array(8 - h.length - t.length).fill('0') : [];
  return [...h, ...fill, ...t].map((g) => parseInt(g || '0', 16));
}

function isBlockedV6(ip) {
  const g = v6Groups(ip);
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true; // unparseable → block
  const allZeroUntil = (i) => g.slice(0, i).every((x) => x === 0);
  if (allZeroUntil(8)) return true;                                   // ::
  if (allZeroUntil(7) && g[7] === 1) return true;                     // ::1 loopback
  if ((g[0] & 0xfe00) === 0xfc00) return true;                        // fc00::/7 unique-local
  if ((g[0] & 0xffc0) === 0xfe80) return true;                        // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true;                        // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;                // documentation
  // IPv4 embedded: mapped ::ffff:a.b.c.d, compatible ::a.b.c.d, NAT64 64:ff9b::a.b.c.d
  const embedded = (allZeroUntil(5) && (g[5] === 0xffff || g[5] === 0)) || (g[0] === 0x64 && g[1] === 0xff9b);
  if (embedded) {
    const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    return isBlockedV4(v4);
  }
  return false;
}

/** true if the IP must never be contacted from the server. */
function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isBlockedV4(ip);
  if (v === 6) return isBlockedV6(ip);
  return true;
}

// ── URL validation (cheap, synchronous; for request validation) ────

/**
 * Checks what can be checked without DNS. Used when a user SAVES a webhook,
 * to give a fast, clear error. The full check runs again at send time.
 * @returns {string|null} error message, or null if OK
 */
function checkUrlSyntax(raw, { allowPrivate = false } = {}) {
  let u;
  try { u = new URL(raw); } catch (_) { return 'Invalid URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http:// and https:// URLs are allowed';
  if (u.username || u.password) return 'Credentials in the URL are not allowed';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (allowPrivate) return null;
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) return 'Internal hostnames are not allowed';
  if (net.isIP(host) && isPrivateIp(host)) return 'Private, loopback and link-local addresses are not allowed';
  return null;
}

// ── The request itself ─────────────────────────────────────────────

/**
 * @param {string} url
 * @param {{ method?: string, headers?: object, body?: string, timeoutMs?: number, allowPrivate?: boolean, lookup?: Function }} [opts]
 *   allowPrivate — tests/local development only (env ALLOW_PRIVATE_WEBHOOKS=true)
 * @returns {Promise<{ status: number, body: string }>}
 */
async function safeFetch(url, opts = {}) {
  const allowPrivate = opts.allowPrivate ?? process.env.ALLOW_PRIVATE_WEBHOOKS === 'true';
  const syntaxError = checkUrlSyntax(url, { allowPrivate });
  if (syntaxError) throw blocked(syntaxError);

  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const resolve = opts.lookup || ((h) => dns.promises.lookup(h, { all: true, verbatim: true }));

  // Resolve once, check EVERY address (a host may return a public and a private IP).
  const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await resolve(host);
  if (!addrs.length) throw blocked(`Could not resolve ${host}`);
  if (!allowPrivate) {
    const bad = addrs.find((a) => isPrivateIp(a.address));
    if (bad) throw blocked(`${host} resolves to a private/internal address (${bad.address})`);
  }
  const pinned = addrs[0];

  const mod = u.protocol === 'https:' ? https : http;
  const body = opts.body || '';
  return new Promise((resolvePromise, reject) => {
    const req = mod.request(u, {
      method: opts.method || 'POST',
      headers: { 'User-Agent': 'TraceNest-Alerts/1.0', 'Content-Length': Buffer.byteLength(body), ...opts.headers },
      // Connect to the IP we validated, never a fresh DNS answer.
      lookup: (_h, o, cb) => (o && o.all ? cb(null, [pinned]) : cb(null, pinned.address, pinned.family)),
    }, (res) => {
      let size = 0;
      const chunks = [];
      res.on('data', (c) => {
        size += c.length;
        if (size <= MAX_RESPONSE_BYTES) chunks.push(c);
        else res.destroy();
      });
      res.on('end', () => resolvePromise({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('close', () => resolvePromise({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(opts.timeoutMs || 5000, () => req.destroy(new Error(`Timed out after ${opts.timeoutMs || 5000}ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

function blocked(message) {
  const err = new Error(message);
  err.code = 'SSRF_BLOCKED';
  err.retryable = false;
  return err;
}

module.exports = { safeFetch, checkUrlSyntax, isPrivateIp };
