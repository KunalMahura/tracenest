'use strict';

/**
 * Browser integration tests against a minimal fake `window`.
 * Each test file runs in its own process under `node --test`, so installing
 * these globals cannot leak into the other test files.
 */

const test = require('node:test');
const assert = require('node:assert');

// ── Minimal fake browser ───────────────────────────────────────────

function emitter() {
  const l = {};
  return {
    addEventListener(t, fn) { (l[t] = l[t] || []).push(fn); },
    dispatch(t, e) { (l[t] || []).forEach((fn) => fn(e)); },
  };
}

const win = emitter();
const doc = emitter();
doc.visibilityState = 'visible';
const fetchCalls = [];
const beacons = [];
const consoleCalls = [];
let nextFetch = () => Promise.resolve({ status: 200, headers: { get: () => null } });

class FakeXHR {
  constructor() { this.l = {}; this.status = 0; }
  addEventListener(t, fn) { (this.l[t] = this.l[t] || []).push(fn); }
  fire(t) { (this.l[t] || []).forEach((fn) => fn()); }
  open() {}
  setRequestHeader() {}
  send() {}
}

Object.assign(win, {
  location: { href: 'https://shop.example.com/' },
  navigator: {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    sendBeacon: (url, body) => { beacons.push({ url, body }); return true; },
  },
  history: { pushState(_s, _t, url) { win.location.href = 'https://shop.example.com' + url; }, replaceState() {} },
  console: { error: (...a) => consoleCalls.push(a) },
  fetch: (...args) => { fetchCalls.push(args); return nextFetch(...args); },
  XMLHttpRequest: FakeXHR,
  document: doc,
});
global.window = win;

const TraceNest = require('../src/browser');
const DSN = 'https://pk_test@api.tracenest.dev/proj1';
const client = TraceNest.init({ dsn: DSN, release: '2.0.0', environment: 'test', transport: { batchSize: 1000, flushInterval: 1e9 } });
const queue = () => client.transport.queue;
const last = () => queue()[queue().length - 1];
const reset = () => { queue().length = 0; client.breadcrumbs.clear(); };

// ── Tests ──────────────────────────────────────────────────────────

test('uncaught error (window "error") is captured with browser/OS context', () => {
  reset();
  win.dispatch('error', { error: new TypeError('x is undefined'), message: 'x is undefined', filename: 'app.js', lineno: 10, colno: 5 });
  const e = last();
  assert.strictEqual(e.type, 'TypeError');
  assert.strictEqual(e.mechanism, 'onerror');
  assert.strictEqual(e.url, 'https://shop.example.com/');
  assert.deepStrictEqual(e.context.browser, { name: 'Chrome', version: '131.0.0.0' });
  assert.strictEqual(e.context.os.name, 'Windows');
  assert.strictEqual(e.release, '2.0.0');
});

test('resource load errors (no message, no error) are ignored', () => {
  reset();
  win.dispatch('error', {});
  assert.strictEqual(queue().length, 0);
});

test('unhandled promise rejection is captured', () => {
  reset();
  win.dispatch('unhandledrejection', { reason: new Error('payment failed') });
  assert.strictEqual(last().mechanism, 'unhandledrejection');
  assert.strictEqual(last().message, 'Error: payment failed');
});

test('console.error is captured AND still printed', () => {
  reset();
  consoleCalls.length = 0;
  win.console.error('Cart total is', NaN);
  assert.strictEqual(consoleCalls.length, 1, 'original console.error ran');
  assert.strictEqual(last().mechanism, 'console');
  assert.strictEqual(last().message, 'Cart total is NaN');
});

test('fetch 500 is captured, breadcrumbed and the Response returned unchanged', async () => {
  reset();
  const res = { status: 500, headers: { get: () => null } };
  nextFetch = () => Promise.resolve(res);
  const out = await win.fetch('/api/orders?token=abc', { method: 'post' });
  assert.strictEqual(out, res);
  assert.strictEqual(last().message, 'HTTP 500: POST /api/orders?token=[Filtered]');
  assert.strictEqual(last().mechanism, 'fetch');
  assert.strictEqual(client.breadcrumbs.snapshot()[0].data.status, 500);
});

test('fetch 200 only adds a breadcrumb', async () => {
  reset();
  nextFetch = () => Promise.resolve({ status: 200, headers: { get: () => null } });
  await win.fetch('/api/ok');
  assert.strictEqual(queue().length, 0);
  assert.strictEqual(client.breadcrumbs.snapshot()[0].category, 'fetch');
});

test('fetch network error / timeout is captured and re-thrown to the app', async () => {
  reset();
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
  nextFetch = () => Promise.reject(abort);
  await assert.rejects(win.fetch('/api/slow'), (err) => err === abort);
  assert.match(last().message, /^Request aborted or timed out: GET \/api\/slow/);
});

test("the SDK's own ingest requests are never captured (no infinite loop)", async () => {
  reset();
  nextFetch = () => Promise.resolve({ status: 500, headers: { get: () => null } });
  await win.fetch('https://api.tracenest.dev/api/ingest/events?project=proj1&key=pk_test', { method: 'POST' });
  assert.strictEqual(queue().length, 0);
  assert.strictEqual(client.breadcrumbs.snapshot().length, 0);
});

test('XHR timeout and 404 are captured', () => {
  reset();
  const x = new win.XMLHttpRequest();
  x.open('GET', '/api/report');
  x.send();
  x.fire('timeout'); x.fire('loadend');
  assert.match(last().message, /^Request timed out: GET \/api\/report/);

  const y = new win.XMLHttpRequest();
  y.open('get', '/api/missing');
  y.send();
  y.status = 404; y.fire('loadend');
  assert.strictEqual(last().message, 'HTTP 404: GET /api/missing');
  assert.strictEqual(last().mechanism, 'xhr');
});

test('click and navigation breadcrumbs are attached to the next event (max 20)', () => {
  reset();
  doc.dispatch('click', { target: { tagName: 'BUTTON', id: 'pay', className: 'btn primary big', getAttribute: () => null } });
  win.history.pushState({}, '', '/checkout');
  for (let i = 0; i < 30; i++) doc.dispatch('click', { target: { tagName: 'A', className: '' } });
  TraceNest.captureMessage('after clicks');
  const crumbs = last().breadcrumbs;
  assert.strictEqual(crumbs.length, 20);

  reset();
  doc.dispatch('click', { target: { tagName: 'BUTTON', id: 'pay', className: 'btn primary big', getAttribute: () => null } });
  win.history.pushState({}, '', '/thanks');
  TraceNest.captureMessage('x');
  const [click, nav] = last().breadcrumbs;
  assert.strictEqual(click.message, 'button#pay.btn.primary');
  assert.deepStrictEqual(nav.data, { from: 'https://shop.example.com/checkout', to: 'https://shop.example.com/thanks' });
});

test('pagehide flushes the queue with sendBeacon', () => {
  reset();
  beacons.length = 0;
  TraceNest.captureMessage('leaving');
  win.dispatch('pagehide', {});
  const eventBeacons = beacons.filter((b) => b.url.includes('/api/ingest/events'));
  assert.strictEqual(eventBeacons.length, 1);
  assert.strictEqual(eventBeacons[0].url, 'https://api.tracenest.dev/api/ingest/events?project=proj1&key=pk_test');
  assert.strictEqual(JSON.parse(eventBeacons[0].body).events[0].message, 'leaving');
  assert.strictEqual(queue().length, 0);
});

test('transport sends with the ORIGINAL fetch as text/plain (no CORS preflight)', async () => {
  reset();
  fetchCalls.length = 0;
  nextFetch = () => Promise.resolve({ status: 202, headers: { get: () => null } });
  TraceNest.captureMessage('send me');
  await client.flush();
  const [url, opts] = fetchCalls[0];
  assert.match(url, /\/api\/ingest\/events\?/);
  assert.strictEqual(opts.headers['Content-Type'], 'text/plain;charset=UTF-8');
  assert.strictEqual(opts.credentials, 'omit');
  assert.strictEqual(queue().length, 0);
});

test('a bad DSN logs once and never throws into the page', () => {
  assert.doesNotThrow(() => TraceNest.init({ dsn: 'nope' }));
  assert.strictEqual(TraceNest.getClient(), null);
  assert.doesNotThrow(() => TraceNest.captureException(new Error('x')));
  TraceNest.init({ dsn: DSN }); // restore for any later test
});

test('user agent parsing covers common browsers', () => {
  const p = TraceNest._parseUserAgent;
  assert.strictEqual(p('Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36 Edg/120.0.1').browser.name, 'Edge');
  assert.strictEqual(p('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_1) Version/17.1 Safari/605.1.15').os.version, '14.1');
  assert.deepStrictEqual(p('Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) Version/17.2 Mobile Safari/604.1').os, { name: 'iOS', version: '17.2' });
  assert.strictEqual(p('Mozilla/5.0 (Android 14; Mobile; rv:121.0) Gecko/121.0 Firefox/121.0').browser.name, 'Firefox');
});

test('sessions: started once, errored on first error, crashed once on an unhandled error', () => {
  TraceNest.init({ dsn: DSN, release: '5.0.0', environment: 'production', transport: { flushInterval: 1e9 } });
  const c = TraceNest.getClient();
  c.sampleRate = 0; // sessions must count errors even when events are sampled out
  // the session transport is module-private: read what it queued through a beacon flush
  beacons.length = 0;
  win.console.error('handled problem');           // → errored
  win.dispatch('error', { error: new Error('boom'), message: 'boom' }); // → crashed
  win.dispatch('error', { error: new Error('boom2'), message: 'boom2' }); // no new state
  win.dispatch('pagehide', {});
  const sess = beacons.filter((b) => b.url.includes('/api/ingest/sessions')).flatMap((b) => JSON.parse(b.body).sessions);
  assert.deepStrictEqual(sess.map((s) => s.status), ['started', 'errored', 'crashed']);
  assert.ok(sess.every((s) => s.sid === sess[0].sid && s.release === '5.0.0' && s.environment === 'production'));
  assert.ok(sess.every((s) => !('did' in s)), 'no user set → no did field (never null)');
  assert.strictEqual(c.transport.queue.length, 0, 'events were sampled out, sessions still counted');
});

test('sessions: no release → no sessions', () => {
  TraceNest.init({ dsn: DSN, transport: { flushInterval: 1e9 } });
  beacons.length = 0;
  win.dispatch('error', { error: new Error('x'), message: 'x' });
  win.dispatch('pagehide', {});
  assert.strictEqual(beacons.filter((b) => b.url.includes('/sessions')).length, 0);
});
