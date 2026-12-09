'use strict';

/** Phase 4: W3C traceparent propagation (browser) and continuation (Node). */

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { newTraceparent, parseTraceparent, shouldPropagate } = require('../src/core/trace');

const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

test('newTraceparent / parseTraceparent round-trip and reject invalid headers', () => {
  const t = newTraceparent();
  assert.match(t.header, TP);
  assert.deepStrictEqual(parseTraceparent(t.header), { traceId: t.traceId, parentSpanId: t.spanId, sampled: true });
  assert.strictEqual(parseTraceparent('garbage'), null);
  assert.strictEqual(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null); // all-zero trace id
  assert.strictEqual(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), null); // invalid version
  assert.strictEqual(parseTraceparent(undefined), null);
});

test('shouldPropagate only matches configured targets', () => {
  const targets = ['https://api.shop.com', /^https:\/\/shop\.com\/api\//];
  assert.strictEqual(shouldPropagate('https://api.shop.com/orders', targets), true);
  assert.strictEqual(shouldPropagate('/api/cart', targets, 'https://shop.com/checkout'), true); // relative → absolute
  assert.strictEqual(shouldPropagate('https://cdn.other.com/x.js', targets), false);
  assert.strictEqual(shouldPropagate('https://api.shop.com/orders', []), false); // opt-in: no targets, no header
});

// ── Browser: header injection ──────────────────────────────────────

test('browser: fetch/XHR to targets get traceparent; failures carry the same trace id', async () => {
  const sent = [];
  const xhrHeaders = [];
  class FakeXHR {
    constructor() { this.l = {}; this.status = 0; }
    addEventListener(t, fn) { (this.l[t] = this.l[t] || []).push(fn); }
    fire(t) { (this.l[t] || []).forEach((fn) => fn()); }
    open() {}
    setRequestHeader(k, v) { xhrHeaders.push([k, v]); }
    send() {}
  }
  const listeners = {};
  global.window = {
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    location: { href: 'https://shop.com/checkout' },
    navigator: { userAgent: 'Chrome/120.0' },
    history: { pushState() {}, replaceState() {} },
    console: { error() {} },
    fetch: (input, init) => { sent.push({ input, init }); return Promise.resolve({ status: init && init.__status || 502, headers: { get: () => null } }); },
    XMLHttpRequest: FakeXHR,
    document: { addEventListener() {}, visibilityState: 'visible' },
  };
  delete require.cache[require.resolve('../src/browser')];
  const TN = require('../src/browser');
  const client = TN.init({ dsn: 'https://pk@api.tracenest.dev/p1', tracePropagationTargets: ['/api/'], transport: { flushInterval: 1e9 } });

  await window.fetch('/api/orders', { method: 'POST', headers: { 'X-App': '1' } });
  const h = sent[0].init.headers;
  assert.ok(h instanceof Headers);
  const [, traceId] = h.get('traceparent').match(TP);
  assert.strictEqual(h.get('x-app'), '1', "the app's own headers are kept");

  const ev = client.transport.queue[0];
  assert.strictEqual(ev.message, 'HTTP 502: POST /api/orders');
  assert.strictEqual(ev.trace_id, traceId, 'the error event carries the request trace id');
  assert.strictEqual(client.breadcrumbs.snapshot()[0].data.traceId, traceId);

  await window.fetch('https://cdn.other.com/lib.js');
  assert.strictEqual(sent[1].init, undefined, 'non-target requests are untouched');

  const x = new window.XMLHttpRequest();
  x.open('GET', '/api/report');
  x.send();
  assert.strictEqual(xhrHeaders[0][0], 'traceparent');
  assert.match(xhrHeaders[0][1], TP);
  delete global.window;
});

// ── Node: continuation via AsyncLocalStorage ───────────────────────

test('node: requestHandler continues the incoming trace across awaits; errors carry it', async () => {
  const TN = require('../src/node');
  const client = TN.init({ dsn: 'http://pk@127.0.0.1:9/p', autoCapture: false, transport: { flushInterval: 1e9 } });
  const mw = TN.requestHandler();
  const incoming = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  const seen = await new Promise((resolve) => {
    const req = { headers: { traceparent: incoming } };
    mw(req, {}, async () => {
      await new Promise((r) => setTimeout(r, 5)); // async hop: context must survive
      TN.captureException(new Error('db timeout'));
      resolve({ ctx: TN.getTraceContext(), reqCtx: req.tracenest });
    });
  });
  assert.strictEqual(seen.ctx.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.strictEqual(seen.ctx.parentSpanId, '00f067aa0ba902b7');
  assert.strictEqual(client.transport.queue[0].trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.strictEqual(TN.getTraceContext(), undefined, 'no context leaks outside the request');
});

test('node: legacy tracenest() middleware stamps the trace id on the request log and on logs inside the handler', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { received.push(JSON.parse(b)); res.writeHead(202).end('{"success":true,"data":{}}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { tracenest } = require('..');
  const mw = tracenest({ apiKey: 'tn_test', host: `http://127.0.0.1:${server.address().port}`, flushInterval: 1e9 });

  const { EventEmitter } = require('events');
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent: true, writableFinished: true });
  const req = { method: 'GET', url: '/api/orders', originalUrl: '/api/orders', headers: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' } };
  await new Promise((resolve) => mw(req, res, async () => {
    await Promise.resolve();
    mw.client.info('loading orders'); // nested log, no traceId passed explicitly
    resolve();
  }));
  res.emit('finish');
  await mw.client.flush();
  await mw.client.shutdown();
  server.close();

  const logs = received.flatMap((b) => b.logs);
  assert.strictEqual(logs.length, 2);
  assert.ok(logs.every((l) => l.traceId === '11111111111111111111111111111111'));
});
