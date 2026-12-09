'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

/** Local fake TraceNest server that records every event it receives. */
function startServer(status = 202) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(status).end('{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, received, dsn: `http://pk_node@127.0.0.1:${server.address().port}/projN` });
  }));
}

test('Node: captureException is delivered to /api/ingest/events', async () => {
  const { server, received, dsn } = await startServer();
  const TN = require('../src/node');
  TN.init({ dsn, release: '3.1.0', environment: 'staging', autoCapture: false });
  TN.setUser({ id: 'user-7' });
  const id = TN.captureException(new RangeError('bad index'));
  await TN.flush();
  server.close();

  assert.strictEqual(received.length, 1);
  assert.strictEqual(received[0].url, '/api/ingest/events?project=projN&key=pk_node');
  const e = received[0].body.events[0];
  assert.strictEqual(e.event_id, id);
  assert.strictEqual(e.type, 'RangeError');
  assert.strictEqual(e.platform, 'node');
  assert.strictEqual(e.context.runtime.name, 'node');
  assert.strictEqual(e.release, '3.1.0');
  assert.match(e.user.id_hash, /^[0-9a-f]{64}$/);
});

test('Node: expressErrorHandler records the error and calls next(err)', () => {
  const TN = require('../src/node');
  const client = TN.getClient();
  client.transport.queue.length = 0;
  const err = new Error('db down');
  let passed;
  TN.expressErrorHandler()(err, { method: 'GET', originalUrl: '/users/1?token=s', baseUrl: '', route: { path: '/users/:id' } }, {}, (e) => { passed = e; });
  assert.strictEqual(passed, err);
  const e = client.transport.queue[0];
  assert.strictEqual(e.mechanism, 'express');
  assert.strictEqual(e.tags.route, '/users/:id');
  assert.strictEqual(e.extra.url, '/users/1?token=[Filtered]');
});

/** Runs a small script in a child process (process-level handlers must not touch the test runner). */
function runChild(code, dsn) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code], { env: { ...process.env, DSN: dsn, SDK: path.join(__dirname, '..', 'src', 'node.js') } });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (exitCode) => resolve({ exitCode, stderr }));
  });
}

test('Node: uncaughtException is sent, then the process still exits with code 1', async () => {
  const { server, received, dsn } = await startServer();
  const { exitCode, stderr } = await runChild(
    "require(process.env.SDK).init({ dsn: process.env.DSN }); setTimeout(() => { throw new Error('crash!'); }, 10);",
    dsn
  );
  server.close();
  assert.strictEqual(exitCode, 1, 'Node default crash behaviour is preserved');
  assert.match(stderr, /crash!/);
  const e = received[0].body.events[0];
  assert.strictEqual(e.level, 'fatal');
  assert.strictEqual(e.mechanism, 'uncaughtException');
});

test('Node: unhandledRejection is sent and exits with code 1', async () => {
  const { server, received, dsn } = await startServer();
  const { exitCode } = await runChild(
    "require(process.env.SDK).init({ dsn: process.env.DSN }); Promise.reject(new Error('nobody caught me'));",
    dsn
  );
  server.close();
  assert.strictEqual(exitCode, 1);
  assert.strictEqual(received[0].body.events[0].mechanism, 'unhandledRejection');
});

test('Node: a crash still exits within ~2s when TraceNest is unreachable', async () => {
  const started = Date.now();
  const { exitCode } = await runChild(
    "require(process.env.SDK).init({ dsn: process.env.DSN }); throw new Error('offline crash');",
    'http://pk@127.0.0.1:9/p' // port 9: nothing listens
  );
  assert.strictEqual(exitCode, 1);
  assert.ok(Date.now() - started < 4000);
});

test('Node: if the app has its own uncaughtException handler, the SDK does not exit', async () => {
  const { server, received, dsn } = await startServer();
  const { exitCode } = await runChild(
    "const tn = require(process.env.SDK); tn.init({ dsn: process.env.DSN });" +
    "process.on('uncaughtException', () => { tn.flush().then(() => process.exit(7)); });" +
    "throw new Error('handled by app');",
    dsn
  );
  server.close();
  assert.strictEqual(exitCode, 7, "the app's own handler decides");
  assert.strictEqual(received.length, 1);
});

// ── Backward compatibility of the 1.x entry point ─────────────────

test('index.js: 1.x API is unchanged', () => {
  const sdk = require('..');
  assert.strictEqual(typeof sdk.tracenest, 'function');
  assert.strictEqual(typeof sdk.createClient, 'function');
  const c = sdk.init({ apiKey: 'tn_test', host: 'http://127.0.0.1:9', enabled: false });
  assert.ok(c instanceof sdk.TraceNestClient, 'init({ apiKey }) still returns the log client');
  assert.strictEqual(typeof c.errorHandler(), 'function');
  assert.strictEqual(sdk.SDK_VERSION, '1.2.0');
  return c.shutdown();
});

test('index.js: init({ dsn }) enables error monitoring through the top-level helpers', async () => {
  const { server, received, dsn } = await startServer();
  const sdk = require('..');
  const errors = sdk.init({ dsn, autoCapture: false });
  assert.ok(errors && errors.dsn, 'returns the error client when no apiKey');
  sdk.captureMessage('hello from index', 'warning');
  await sdk.flush();
  server.close();
  assert.strictEqual(received[0].body.events[0].message, 'hello from index');
  assert.strictEqual(received[0].body.events[0].level, 'warning');
});
