'use strict';

/** Bug Lab demo backend + dashboard-origin rule (no MongoDB needed). */
process.env.STORAGE = 'memory';
process.env.DASHBOARD_URL = 'https://tracenest.vercel.app';

const request = require('supertest');
const app = require('../src/app');
const { getStore } = require('../src/storage');
const { logQueue } = require('../src/queues/logQueue');
const { getRedis } = require('../src/config/redis');

const store = getStore();
const project = store._addProject({ userId: 'u', name: 'TEST_buglab', publicKey: `pk_lab_${Date.now()}`, allowedOrigins: ['https://my-shop.com'] });
const q = `project=${project._id}&key=${project.publicKey}`;
const TRACE = '0af7651916cd43dd8448eb211c80319c';

afterAll(async () => {
  await logQueue.close();
  await getRedis().quit();
});

describe('Bug Lab demo backend', () => {
  it('allows the traceparent header in the CORS preflight from the dashboard', async () => {
    const res = await request(app).options(`/api/demo/checkout?${q}`)
      .set('Origin', 'https://tracenest.vercel.app')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'traceparent');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers']).toMatch(/traceparent/i);
  });

  it('answers 502 and queues 3 backend logs stamped with the browser trace id', async () => {
    // Log jobs are added with a priority, so BullMQ keeps them in "prioritized"
    const count = async () => { const c = await logQueue.getJobCounts('waiting', 'prioritized'); return c.waiting + c.prioritized; };
    const before = await count();
    const res = await request(app).post(`/api/demo/checkout?${q}`)
      .set('Origin', 'https://tracenest.vercel.app')
      .set('traceparent', `00-${TRACE}-b7ad6b7169203331-01`);
    expect(res.status).toBe(502);
    expect(res.body.data.traceId).toBe(TRACE);

    expect(await count()).toBe(before + 1);
    const [job] = await logQueue.getJobs(['prioritized', 'waiting'], 0, 0, false);
    expect(job.data.logs).toHaveLength(3);
    expect(job.data.logs.every((l) => l.traceId === TRACE)).toBe(true);
    expect(job.data.logs.map((l) => l.level)).toEqual(['info', 'error', 'error']);
  });

  it('rejects a bad DSN key', async () => {
    const res = await request(app).post(`/api/demo/checkout?project=${project._id}&key=pk_wrong`);
    expect(res.status).toBe(401);
  });
});

describe('origin rule', () => {
  const ev = () => ({ events: [{ event_id: require('crypto').randomUUID(), message: 'x' }] });

  it("accepts events from TraceNest's own dashboard (Bug Lab) even when not in allowedOrigins", async () => {
    const res = await request(app).post(`/api/ingest/events?${q}`).set('Origin', 'https://tracenest.vercel.app').send(ev());
    expect(res.status).toBe(202);
  });

  it('still blocks other websites', async () => {
    const res = await request(app).post(`/api/ingest/events?${q}`).set('Origin', 'https://evil.example').send(ev());
    expect(res.status).toBe(403);
  });
});
