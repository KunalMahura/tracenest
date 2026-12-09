'use strict';

/**
 * End-to-end test of error ingestion → grouping → issues API.
 *
 * Uses the in-memory store and in-memory queue (no MongoDB needed) but real
 * Redis for dedupe, quota and rate limiting, exactly like production.
 */
process.env.STORAGE = 'memory';
process.env.EVENT_QUEUE = 'memory';

const crypto = require('crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const env = require('../src/config/env');
const { getStore } = require('../src/storage');
const { getEventQueue } = require('../src/queues/eventQueue');
const { processEventJob } = require('../src/services/eventProcessor');
const { getRedis } = require('../src/config/redis');
const { appEvents, EVENTS } = require('../src/utils/events');

const store = getStore();
const queue = getEventQueue();
queue.process(processEventJob);

const userId = crypto.randomBytes(12).toString('hex');
const token = jwt.sign({ userId, email: 't@test-tracenest.com' }, env.JWT_SECRET);
const project = store._addProject({ userId, name: 'TEST_events', publicKey: `pk_${crypto.randomBytes(16).toString('hex')}` });
const strict = store._addProject({ userId, name: 'TEST_strict', publicKey: 'pk_strict' + Date.now(), allowedOrigins: ['https://shop.example.com', '*.example.org'] });
const otherUsersProject = store._addProject({ userId: 'someone-else', name: 'TEST_other', publicKey: 'pk_other' + Date.now() });

const url = (p = project) => `/api/ingest/events?project=${p._id}&key=${p.publicKey}`;
const uuid = () => crypto.randomUUID();
const STACK = (fn) => `TypeError: x\n    at ${fn} (https://shop.example.com/assets/app-1a2b3c4d.js:1:100)\n    at main (https://shop.example.com/assets/app-1a2b3c4d.js:1:200)`;
const ev = (over = {}) => ({ event_id: uuid(), message: 'TypeError: Cannot read total of order 42', type: 'TypeError', stack: STACK('computeTotal'), level: 'error', release: '1.0.0', environment: 'production', ...over });

const post = (events, p) => request(app).post(url(p)).set('Content-Type', 'text/plain').send(JSON.stringify({ events }));

afterAll(async () => {
  await getRedis().quit();
});

describe('POST /api/ingest/events: auth, validation, limits', () => {
  it('accepts a text/plain batch from the SDK with 202', async () => {
    const res = await post([ev()]);
    expect(res.status).toBe(202);
    expect(res.body.data.accepted).toBe(1);
    expect(res.headers['x-quota-limit']).toBeDefined();
  });

  it('also accepts application/json and a bare single event', async () => {
    const res = await request(app).post(url()).send(ev());
    expect(res.status).toBe(202);
  });

  it('rejects a missing or wrong public key with 401', async () => {
    expect((await request(app).post('/api/ingest/events').send({ events: [ev()] })).status).toBe(401);
    expect((await request(app).post(`/api/ingest/events?project=${project._id}&key=pk_wrong`).send({ events: [ev()] })).status).toBe(401);
  });

  it('enforces the allowed-origins list (CORS protection for the public DSN)', async () => {
    const send = (origin) => request(app).post(url(strict)).set('Origin', origin).send({ events: [ev()] });
    expect((await send('https://evil.com')).status).toBe(403);
    expect((await send('https://shop.example.com')).status).toBe(202);
    expect((await send('https://app.example.org')).status).toBe(202);
    // Server-side senders (no Origin header) are allowed
    expect((await request(app).post(url(strict)).send({ events: [ev()] })).status).toBe(202);
  });

  it('validates events with express-validator (422)', async () => {
    const bad = await post([{ event_id: 'not-a-uuid', message: 'x' }]);
    expect(bad.status).toBe(422);
    expect(bad.body.details[0].field).toBe('events[0].event_id');
    expect((await post([ev({ level: 'catastrophic' })])).status).toBe(422);
    expect((await post([])).status).toBe(422);
    expect((await request(app).post(url()).set('Content-Type', 'text/plain').send('{not json')).status).toBe(400);
  });

  it('enforces the payload size limit (413)', async () => {
    const huge = 'x'.repeat((env.MAX_EVENT_PAYLOAD_KB + 10) * 1024);
    const res = await request(app).post(url()).set('Content-Type', 'text/plain').send(huge);
    expect(res.status).toBe(413);
  });

  it('dedupes by event_id (an SDK retry is accepted once)', async () => {
    const e = ev();
    const first = await post([e]);
    const retry = await post([e, ev()]);
    expect(first.body.data.accepted).toBe(1);
    expect(retry.body.data).toMatchObject({ accepted: 1, duplicates: 1 });
  });

  it('returns 429 with Retry-After when the daily event quota is used up', async () => {
    const tiny = store._addProject({ userId, name: 'TEST_quota', publicKey: 'pk_quota' + Date.now(), dailyEventQuota: 2 });
    expect((await post([ev(), ev()], tiny)).status).toBe(202);
    const over = await post([ev()], tiny);
    expect(over.status).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
  });
});

describe('grouping, issues API and regressions', () => {
  let issueId;

  beforeAll(async () => {
    await queue.drain();
  });

  it('groups the same bug (different data) into one issue and counts it', async () => {
    const before = (await store.listIssues(project._id, { status: 'all' })).issues.find((i) => i.culprit.startsWith('computeTotal'));
    const baseCount = before ? before.count : 0;
    await post([ev({ message: 'TypeError: Cannot read total of order 7' }), ev({ message: 'TypeError: Cannot read total of order 99', user: { id_hash: 'u1' } })]);
    await queue.drain();

    const { issues } = await store.listIssues(project._id, { status: 'all' });
    const issue = issues.find((i) => i.culprit.startsWith('computeTotal'));
    expect(issue.count).toBe(baseCount + 2);
    expect(issue.culprit).toBe('computeTotal (/assets/app.js)');
    expect(issue.releases).toContain('1.0.0');
    expect(issue.usersAffected).toBe(1);
    issueId = issue._id;
  });

  it('creates a separate issue for a different bug, and emits a "new issue" event', async () => {
    const seen = [];
    const onEvent = (p) => seen.push(p);
    appEvents.on(EVENTS.ISSUE_EVENT, onEvent);
    await post([ev({ message: 'RangeError: bad index', type: 'RangeError', stack: STACK('pickSeat') })]);
    await queue.drain();
    appEvents.off(EVENTS.ISSUE_EVENT, onEvent);
    expect(seen).toHaveLength(1);
    expect(seen[0].isNew).toBe(true);
    expect(seen[0].issue.type).toBe('RangeError');
  });

  it('lists, filters and searches issues for the owner (JWT)', async () => {
    const res = await request(app).get(`/api/projects/${project._id}/issues?status=open&q=pickSeat`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.issues).toHaveLength(1);
    expect(res.body.data.issues[0].type).toBe('RangeError');
  });

  it("returns 404 for another user's project (ownership check)", async () => {
    const res = await request(app).get(`/api/projects/${otherUsersProject._id}/issues`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(404);
    expect((await request(app).get(`/api/projects/${project._id}/issues`)).status).toBe(401);
  });

  it('shows issue detail with the latest event, parsed frames and breadcrumbs', async () => {
    const res = await request(app).get(`/api/projects/${project._id}/issues/${issueId}`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.issue._id).toBe(issueId);
    expect(res.body.data.latestEvent.frames[0]).toMatchObject({ function: 'computeTotal', inApp: true });
  });

  it('resolving then seeing the bug again marks a regression (reopens the issue)', async () => {
    const patch = await request(app).patch(`/api/projects/${project._id}/issues/${issueId}`)
      .set('Authorization', `Bearer ${token}`).send({ status: 'resolved' });
    expect(patch.status).toBe(200);
    expect(patch.body.data.issue.status).toBe('resolved');

    const seen = [];
    const onEvent = (p) => seen.push(p);
    appEvents.on(EVENTS.ISSUE_EVENT, onEvent);
    await post([ev({ release: '1.1.0' })]);
    await queue.drain();
    appEvents.off(EVENTS.ISSUE_EVENT, onEvent);

    expect(seen[0].isRegression).toBe(true);
    const issue = await store.getIssue(project._id, issueId);
    expect(issue.status).toBe('open');
    expect(issue.regressedAt).toBeDefined();
    expect(issue.releases).toEqual(expect.arrayContaining(['1.0.0', '1.1.0']));
  });

  it('rejects an invalid status with 422', async () => {
    const res = await request(app).patch(`/api/projects/${project._id}/issues/${issueId}`)
      .set('Authorization', `Bearer ${token}`).send({ status: 'deleted' });
    expect(res.status).toBe(422);
  });

  it('scrubs PII on the server too (clients other than our SDK)', async () => {
    await post([ev({ message: 'Login failed for kunal@example.com', type: 'AuthError', stack: undefined, extra: { password: 'hunter2' } })]);
    await queue.drain();
    const { issues } = await store.listIssues(project._id, { status: 'all', query: 'Login failed' });
    expect(issues[0].title).toBe('Login failed for [email]');
    const [event] = await store.listEvents(project._id, issues[0]._id);
    expect(event.extra.password).toBe('[Filtered]');
  });

  it('a custom fingerprint from the SDK overrides grouping', async () => {
    await post([
      ev({ message: 'Timeout A', stack: STACK('payA'), fingerprint: ['payment-timeout'] }),
      ev({ message: 'Timeout B', stack: STACK('payB'), fingerprint: ['payment-timeout'] }),
    ]);
    await queue.drain();
    const { issues } = await store.listIssues(project._id, { status: 'all', query: 'Timeout' });
    expect(issues).toHaveLength(1);
    expect(issues[0].count).toBe(2);
  });
});
