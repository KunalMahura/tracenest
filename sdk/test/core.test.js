'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { scrub, scrubString } = require('../src/core/scrub');
const { parseDsn } = require('../src/core/dsn');
const { Transport } = require('../src/core/transport');
const { uuid4, Breadcrumbs, toErrorInfo } = require('../src/core/util');
const { ErrorClient } = require('../src/core/client');

const DSN = 'https://pk_abc123@api.example.com/65f0c0ffee';

// ── PII scrubbing ──────────────────────────────────────────────────

test('scrubString redacts emails, bearer tokens, JWTs, tn_ keys and query secrets', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlX2hlcmU';
  const out = scrubString(
    `user kunal@example.com Authorization: Bearer abc.def.ghi token ${jwt} key tn_0123456789abcdef0123 ` +
    'https://x.com/cb?code=SECRET1&page=2&access_token=SECRET2'
  );
  assert.ok(!out.includes('kunal@example.com'));
  assert.ok(out.includes('[email]'));
  assert.ok(out.includes('Bearer [Filtered]'));
  assert.ok(!out.includes(jwt));
  assert.ok(!out.includes('tn_0123456789abcdef0123'));
  assert.ok(!out.includes('SECRET1') && !out.includes('SECRET2'));
  assert.ok(out.includes('page=2'), 'non-secret params are kept');
});

test('scrub removes sensitive keys (incl. headers), does not mutate, handles cycles', () => {
  const input = { password: 'hunter2', headers: { Authorization: 'Basic xyz', 'X-Api-Key': 'k', accept: 'json' }, nested: { apiKey: 'k2', ok: 1 } };
  input.self = input;
  const out = scrub(input);
  assert.strictEqual(out.password, '[Filtered]');
  assert.strictEqual(out.headers.Authorization, '[Filtered]');
  assert.strictEqual(out.headers['X-Api-Key'], '[Filtered]');
  assert.strictEqual(out.headers.accept, 'json');
  assert.strictEqual(out.nested.apiKey, '[Filtered]');
  assert.strictEqual(out.nested.ok, 1);
  assert.strictEqual(out.self, '[Circular]');
  assert.strictEqual(input.password, 'hunter2', 'input untouched');
});

// ── DSN ────────────────────────────────────────────────────────────

test('parseDsn extracts key, project and ingest URL', () => {
  const d = parseDsn(DSN);
  assert.strictEqual(d.publicKey, 'pk_abc123');
  assert.strictEqual(d.projectId, '65f0c0ffee');
  assert.strictEqual(d.origin, 'https://api.example.com');
  assert.strictEqual(d.ingestUrl, 'https://api.example.com/api/ingest/events?project=65f0c0ffee&key=pk_abc123');
});

test('parseDsn rejects malformed DSNs', () => {
  assert.throws(() => parseDsn('not a url'));
  assert.throws(() => parseDsn('https://api.example.com/proj')); // no key
  assert.throws(() => parseDsn('ftp://k@host/proj'));
});

// ── Utilities ──────────────────────────────────────────────────────

test('uuid4 is a valid v4 UUID', () => {
  assert.match(uuid4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('Breadcrumbs keeps only the last N', () => {
  const b = new Breadcrumbs(20);
  for (let i = 0; i < 25; i++) b.add({ message: String(i) });
  const s = b.snapshot();
  assert.strictEqual(s.length, 20);
  assert.strictEqual(s[0].message, '5');
  assert.strictEqual(s[19].message, '24');
});

test('toErrorInfo handles non-Error throws', () => {
  assert.strictEqual(toErrorInfo(new TypeError('x')).type, 'TypeError');
  assert.match(toErrorInfo({ code: 1 }).message, /Non-Error thrown: {"code":1}/);
  assert.match(toErrorInfo('boom').message, /boom/);
});

// ── Transport ──────────────────────────────────────────────────────

function fakeTransport(statuses, opts) {
  const sent = [];
  const t = new Transport({
    send: (body) => { sent.push(JSON.parse(body)); const s = statuses.shift(); return s === 'net' ? Promise.reject(new Error('down')) : Promise.resolve({ status: s }); },
    setTimer: () => null, // tests drive flush() by hand
  }, Object.assign({ batchSize: 100 }, opts));
  return { t, sent };
}

test('transport sends a batch and clears the queue on 202', async () => {
  const { t, sent } = fakeTransport([202]);
  t.add({ a: 1 }); t.add({ a: 2 });
  await t.flush();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].events.length, 2);
  assert.strictEqual(t.queue.length, 0);
});

test('transport retries 5xx / network errors with exponential backoff', async () => {
  const { t } = fakeTransport([503, 'net', 202]);
  t.add({ a: 1 });
  await t.flush();
  assert.strictEqual(t.queue.length, 1, 'batch put back');
  const first = t.blockedUntil - Date.now();
  assert.ok(first > 500 && first <= 1000, 'first backoff ~1s');

  t.blockedUntil = 0; await t.flush();
  const second = t.blockedUntil - Date.now();
  assert.ok(second > 1500 && second <= 2000, 'second backoff ~2s');

  t.blockedUntil = 0; await t.flush();
  assert.strictEqual(t.queue.length, 0);
  assert.strictEqual(t.failures, 0, 'reset after success');
});

test('transport drops non-retryable 4xx and honours Retry-After on 429', async () => {
  const { t } = fakeTransport([400]);
  t.add({ a: 1 });
  await t.flush();
  assert.strictEqual(t.queue.length, 0);
  assert.strictEqual(t.dropped, 1);

  const t2 = new Transport({ send: () => Promise.resolve({ status: 429, retryAfter: 30 }), setTimer: () => null });
  t2.add({ a: 1 });
  await t2.flush();
  const wait = t2.blockedUntil - Date.now();
  assert.ok(wait > 29000 && wait <= 30000);
});

test('transport caps the queue (oldest dropped)', () => {
  const { t } = fakeTransport([], { maxQueue: 3, batchSize: 100 });
  for (let i = 0; i < 5; i++) t.add({ i });
  assert.deepStrictEqual(t.queue.map((e) => e.i), [2, 3, 4]);
  assert.strictEqual(t.dropped, 2);
});

test('transport never rejects even if send throws synchronously', async () => {
  const t = new Transport({ send: () => { throw new Error('sync'); }, setTimer: () => null });
  t.add({});
  await t.flush(); // must not throw
  assert.strictEqual(t.queue.length, 1);
});

// ── ErrorClient ────────────────────────────────────────────────────

const fakePlatform = () => ({
  name: 'test',
  send: () => Promise.resolve({ status: 202 }),
  hash: (s) => require('crypto').createHash('sha256').update(s).digest('hex'),
  context: () => ({ url: 'https://shop.example.com/cart?token=abc', runtime: { os: { name: 'Linux' } } }),
});

test('captureException builds a complete, scrubbed event', () => {
  const c = new ErrorClient({ dsn: DSN, release: '1.4.0', environment: 'production' }, fakePlatform());
  c.addBreadcrumb({ category: 'ui.click', message: 'button#pay' });
  c.setUser({ id: 42, email: 'a@b.com' });
  const id = c.captureException(new Error('Card declined for a@b.com'), { extra: { password: 'x' } });

  const e = c.transport.queue[0];
  assert.strictEqual(e.event_id, id);
  assert.strictEqual(e.level, 'error');
  assert.strictEqual(e.type, 'Error');
  assert.ok(e.stack.includes('core.test.js'));
  assert.strictEqual(e.message, 'Error: Card declined for [email]');
  assert.strictEqual(e.url, 'https://shop.example.com/cart?token=[Filtered]');
  assert.strictEqual(e.release, '1.4.0');
  assert.strictEqual(e.environment, 'production');
  assert.strictEqual(e.extra.password, '[Filtered]');
  assert.strictEqual(e.breadcrumbs.length, 1);
  assert.match(e.timestamp, /^\d{4}-\d\d-\d\dT/);
  // user id is a salted hash; raw id and email are never sent
  assert.match(e.user.id_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(e).includes('a@b.com'));
  assert.notStrictEqual(e.user.id_hash, fakePlatform().hash('42'), 'salted with project id');
});

test('sampleRate 0 sends nothing; beforeSend can drop or edit; a throwing beforeSend keeps the event', () => {
  const none = new ErrorClient({ dsn: DSN, sampleRate: 0 }, fakePlatform());
  none.captureMessage('x');
  assert.strictEqual(none.transport.queue.length, 0);

  const drop = new ErrorClient({ dsn: DSN, beforeSend: () => null }, fakePlatform());
  drop.captureMessage('x');
  assert.strictEqual(drop.transport.queue.length, 0);

  const edit = new ErrorClient({ dsn: DSN, beforeSend: (e) => Object.assign(e, { tags: { team: 'payments' } }) }, fakePlatform());
  edit.captureMessage('x');
  assert.strictEqual(edit.transport.queue[0].tags.team, 'payments');

  const buggy = new ErrorClient({ dsn: DSN, beforeSend: () => { throw new Error('bug'); } }, fakePlatform());
  buggy.captureMessage('x');
  assert.strictEqual(buggy.transport.queue.length, 1);
});

test('custom fingerprint is passed through', () => {
  const c = new ErrorClient({ dsn: DSN }, fakePlatform());
  c.captureException(new Error('x'), { fingerprint: ['checkout', 42] });
  assert.deepStrictEqual(c.transport.queue[0].fingerprint, ['checkout', '42']);
});

test('capture never throws, even if the platform context throws', () => {
  const p = fakePlatform();
  p.context = () => { throw new Error('boom'); };
  const c = new ErrorClient({ dsn: DSN }, p);
  assert.strictEqual(c.captureMessage('x'), undefined);
});
