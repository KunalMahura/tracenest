'use strict';

/** Phase 4: trace correlation between frontend errors and backend logs. */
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
const { normalizeLog } = require('../src/services/ingest.service');
const { traceIdsOf } = require('../src/controllers/issues.controller');
const { getRedis } = require('../src/config/redis');

const store = getStore();
getEventQueue().process(processEventJob);
const userId = crypto.randomBytes(12).toString('hex');
const token = jwt.sign({ userId }, env.JWT_SECRET);
const project = store._addProject({ userId, name: 'TEST_trace', publicKey: `pk_${Date.now()}` });

afterAll(() => getRedis().quit());

const T1 = 'aaaabbbbccccddddeeeeffff00001111';
const T2 = '0123456789abcdef0123456789abcdef';

describe('log ingestion keeps a valid traceId', () => {
  it('accepts top-level or meta.traceId; drops malformed ones', () => {
    expect(normalizeLog({ message: 'x', traceId: T1 }).traceId).toBe(T1);
    expect(normalizeLog({ message: 'x', meta: { traceId: T1 } }).traceId).toBe(T1);
    expect(normalizeLog({ message: 'x', traceId: 'not-a-trace' }).traceId).toBeUndefined();
    expect(normalizeLog({ message: 'x', traceId: '0'.repeat(32) }).traceId).toBeUndefined();
  });
});

describe('issue → related backend logs', () => {
  it('collects trace ids from the event and from network breadcrumbs', () => {
    expect(traceIdsOf({ traceId: T1, breadcrumbs: [{ category: 'fetch', data: { traceId: T2 } }, { category: 'ui.click' }] }).sort())
      .toEqual([T1, T2].sort());
  });

  it('returns the backend logs that share a trace id with the issue', async () => {
    // Backend (Node SDK) logged two lines for the request with trace T1; one unrelated log
    store._addLog({ projectId: project._id, traceId: T1, level: 'error', message: 'POST /api/orders 500', statusCode: 500, timestamp: new Date(Date.now() - 50) });
    store._addLog({ projectId: project._id, traceId: T1, level: 'error', message: 'MongoServerError: E11000 duplicate key', timestamp: new Date(Date.now() - 60) });
    store._addLog({ projectId: project._id, traceId: T2.replace('0', 'f'), message: 'unrelated' });

    // Browser reported the failed call with the same trace id
    const res = await request(app).post(`/api/ingest/events?project=${project._id}&key=${project.publicKey}`)
      .send({ events: [{ event_id: crypto.randomUUID(), message: 'HTTP 500: POST /api/orders', mechanism: 'fetch', trace_id: T1 }] });
    expect(res.status).toBe(202);
    await getEventQueue().drain();

    const { issues } = await store.listIssues(project._id, {});
    const related = await request(app).get(`/api/projects/${project._id}/issues/${issues[0]._id}/related-logs`).set('Authorization', `Bearer ${token}`);
    expect(related.status).toBe(200);
    expect(related.body.data.traceIds).toEqual([T1]);
    expect(related.body.data.logs.map((l) => l.message)).toEqual(['MongoServerError: E11000 duplicate key', 'POST /api/orders 500']); // oldest first
  });

  it('rejects malformed trace ids on events (422)', async () => {
    const res = await request(app).post(`/api/ingest/events?project=${project._id}&key=${project.publicKey}`)
      .send({ events: [{ event_id: crypto.randomUUID(), message: 'x', trace_id: 'nope' }] });
    expect(res.status).toBe(422);
  });
});
