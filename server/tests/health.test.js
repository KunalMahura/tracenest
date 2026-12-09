'use strict';

/** Deep health check. Runs without MongoDB, so it must report "down" + 503 honestly. */
process.env.STORAGE = 'memory';

const request = require('supertest');
const app = require('../src/app');
const { getRedis } = require('../src/config/redis');

afterAll(() => getRedis().quit());

describe('GET /api/health', () => {
  it('reports each dependency, the worker heartbeat and queue depths', async () => {
    await getRedis().set('worker:heartbeat', Date.now(), 'EX', 90);
    const res = await request(app).get('/api/health');
    const { data } = res.body;
    expect(data.checks.redis.status).toBe('up');
    expect(data.checks.worker.status).toBe('up');
    expect(data.checks.queues.events).toEqual(expect.objectContaining({ waiting: expect.any(Number), failed: expect.any(Number) }));
    expect(data.features).toEqual(expect.objectContaining({ aiAnalysis: expect.any(Boolean), email: expect.any(Boolean) }));
    // MongoDB isn't connected in this unit test → "down" and 503 (in CI with Mongo connected it is "ok")
    if (data.checks.mongodb.status === 'down') {
      expect(res.status).toBe(503);
      expect(data.status).toBe('down');
    } else {
      expect(res.status).toBe(200);
    }
  });

  it('marks a missing worker heartbeat', async () => {
    await getRedis().del('worker:heartbeat');
    const res = await request(app).get('/api/health');
    expect(res.body.data.checks.worker).toMatchObject({ status: 'down' });
  });
});
