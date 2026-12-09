'use strict';

/**
 * Same pipeline as events.ingest.test.js but against the REAL MongoDB store
 * (runs in CI, which has a MongoDB service). Verifies the Mongo-specific parts:
 * atomic upsert, regression via conditional update, HyperLogLog user count,
 * DSN endpoints and the lazy public-key backfill.
 */
process.env.STORAGE = 'mongo'; // explicit: this file tests the MongoDB store
process.env.EVENT_QUEUE = 'memory';

const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const { setupTestDB, teardownTestDB } = require('./helpers');
const Project = require('../src/models/Project');
const Issue = require('../src/models/Issue');
const Event = require('../src/models/Event');
const { getEventQueue } = require('../src/queues/eventQueue');
const { processEventJob } = require('../src/services/eventProcessor');

const queue = getEventQueue();
queue.process(processEventJob);

let token, projectId, dsnQuery;

beforeAll(async () => {
  await setupTestDB();
  await Promise.all([Issue.syncIndexes(), Event.syncIndexes()]);
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Issues Tester', email: `issues_${Date.now()}@test-tracenest.com`, password: 'password123' });
  token = reg.body.data.token;
  const proj = await request(app).post('/api/projects').set('Authorization', `Bearer ${token}`).send({ name: 'TEST_Issues_App' });
  projectId = proj.body.data.project._id;

  const dsn = new URL(proj.body.data.dsn);
  expect(dsn.username).toMatch(/^pk_[0-9a-f]{32}$/);
  expect(dsn.pathname).toBe(`/${projectId}`);
  dsnQuery = `project=${projectId}&key=${dsn.username}`;
});

afterAll(async () => {
  await Promise.all([Issue.deleteMany({ projectId }), Event.deleteMany({ projectId })]);
  await teardownTestDB();
});

const ev = (over = {}) => ({
  event_id: crypto.randomUUID(), type: 'TypeError', message: 'TypeError: order 5 has no total',
  stack: 'TypeError: x\n    at computeTotal (https://x.com/assets/app.js:1:10)', release: '1.0.0', ...over,
});
const post = (events) => request(app).post(`/api/ingest/events?${dsnQuery}`).set('Content-Type', 'text/plain').send(JSON.stringify({ events }));
const auth = (r) => r.set('Authorization', `Bearer ${token}`);

describe('error monitoring on MongoDB', () => {
  it('groups events into one issue with counts and distinct users', async () => {
    expect((await post([ev({ user: { id_hash: 'a' } }), ev({ message: 'TypeError: order 9 has no total', user: { id_hash: 'b' } }), ev({ user: { id_hash: 'a' } })])).status).toBe(202);
    await queue.drain();
    const res = await auth(request(app).get(`/api/projects/${projectId}/issues`));
    expect(res.body.data.total).toBe(1);
    expect(res.body.data.issues[0]).toMatchObject({ count: 3, usersAffected: 2, status: 'open', firstRelease: '1.0.0' });
  });

  it('marks a regression exactly once after resolve', async () => {
    const { issues } = (await auth(request(app).get(`/api/projects/${projectId}/issues`))).body.data;
    const id = issues[0]._id;
    await auth(request(app).patch(`/api/projects/${projectId}/issues/${id}`)).send({ status: 'resolved' });

    const regressions = [];
    const { appEvents, EVENTS } = require('../src/utils/events');
    const on = (p) => p.isRegression && regressions.push(p);
    appEvents.on(EVENTS.ISSUE_EVENT, on);
    await post([ev({ release: '1.1.0' }), ev({ release: '1.1.0' })]);
    await queue.drain();
    appEvents.off(EVENTS.ISSUE_EVENT, on);

    expect(regressions).toHaveLength(1);
    const detail = await auth(request(app).get(`/api/projects/${projectId}/issues/${id}`));
    expect(detail.body.data.issue.status).toBe('open');
    expect(detail.body.data.issue.releases).toEqual(['1.0.0', '1.1.0']);
    expect(detail.body.data.latestEvent.frames[0].function).toBe('computeTotal');
  });

  it('DSN settings: allowed origins are enforced, and old projects get a key lazily', async () => {
    const set = await auth(request(app).patch(`/api/projects/${projectId}/settings`)).send({ allowedOrigins: ['https://shop.example.com'] });
    expect(set.status).toBe(200);
    const blocked = await request(app).post(`/api/ingest/events?${dsnQuery}`).set('Origin', 'https://evil.com').send({ events: [ev()] });
    expect(blocked.status).toBe(403);

    await Project.updateOne({ _id: projectId }, { $unset: { publicKey: 1 } });
    const dsn = await auth(request(app).get(`/api/projects/${projectId}/dsn`));
    expect(dsn.body.data.publicKey).toMatch(/^pk_/);
    expect(dsn.body.data.allowedOrigins).toEqual(['https://shop.example.com']);
  });
});
