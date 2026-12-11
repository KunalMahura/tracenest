'use strict';

/** Phase 5: release health, priority score, release comparison. */
process.env.STORAGE = 'memory';
process.env.EVENT_QUEUE = 'memory';

const crypto = require('crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const env = require('../src/config/env');
const { getStore } = require('../src/storage');
const { getEventQueue } = require('../src/queues/eventQueue');
const { processEventJob, recomputePriorities } = require('../src/services/eventProcessor');
const { computePriority } = require('../src/services/priority');
const { summarize, flagRegressions } = require('../src/services/releaseHealth');
const { getRedis } = require('../src/config/redis');

afterAll(() => getRedis().quit());

describe('priority score', () => {
  const now = Date.now();
  const base = { count: 10, usersAffected: 1, lastSeen: new Date(now), level: 'error', releases: ['1.0'], status: 'open' };

  it('ranks many users above many events from one user', () => {
    expect(computePriority({ ...base, count: 50, usersAffected: 50 }, { now }))
      .toBeGreaterThan(computePriority({ ...base, count: 500, usersAffected: 1 }, { now }));
  });
  it('decays with time since last seen', () => {
    const fresh = computePriority(base, { now });
    const weekOld = computePriority({ ...base, lastSeen: new Date(now - 7 * 24 * 3600e3) }, { now });
    expect(fresh - weekOld).toBeGreaterThan(20);
  });
  it('boosts issues in the latest release, and regressions even more', () => {
    const old = computePriority(base, { latestRelease: '2.0', now });
    const inLatest = computePriority({ ...base, releases: ['2.0'] }, { latestRelease: '2.0', now });
    const regressed = computePriority({ ...base, releases: ['2.0'], regressedAt: new Date() }, { latestRelease: '2.0', now });
    expect(inLatest - old).toBeCloseTo(15);
    expect(regressed - inLatest).toBeCloseTo(10);
  });
});

describe('release health maths', () => {
  const rel = (release, day, started, crashed, errorEvents = 0) => summarize({ release, firstSeen: new Date(2026, 0, day), started, crashed, errored: crashed, errorEvents, newIssues: 0, regressedIssues: 0 });

  it('computes crash-free % and flags a drop vs the previous release', () => {
    const [b, a] = flagRegressions([rel('1.0', 1, 1000, 5, 100), rel('1.1', 2, 1000, 60, 400)]);
    expect(a.crashFreeRate).toBeCloseTo(0.995);
    expect(b.crashFreeRate).toBeCloseTo(0.94);
    expect(b.flags.map((f) => f.type)).toEqual(['crash_free_drop', 'error_rate_up']);
    expect(b.isRegression).toBe(true);
    expect(a.flags).toEqual([]);
  });

  it('does not flag tiny samples (fewer than 20 sessions)', () => {
    const [b] = flagRegressions([rel('1.0', 1, 10, 0), rel('1.1', 2, 10, 5)]);
    expect(b.flags).toEqual([]);
  });
});

describe('sessions endpoint + releases API (end to end)', () => {
  const store = getStore();
  getEventQueue().process(processEventJob);
  const userId = crypto.randomBytes(12).toString('hex');
  const token = jwt.sign({ userId }, env.JWT_SECRET);
  const project = store._addProject({ userId, name: 'TEST_releases', publicKey: `pk_rel_${Date.now()}` });
  const q = `project=${project._id}&key=${project.publicKey}`;
  const auth = (r) => r.set('Authorization', `Bearer ${token}`);

  const sessions = (release, n, crashed) => Array.from({ length: n }, (_, i) => {
    const sid = crypto.randomUUID();
    const out = [{ sid, status: 'started', release, environment: 'production', did: `user-${i % 30}` }];
    if (i < crashed) out.push({ sid, status: 'errored', release }, { sid, status: 'crashed', release });
    return out;
  }).flat();

  async function sendSessions(list) {
    for (let i = 0; i < list.length; i += 100) {
      const res = await request(app).post(`/api/ingest/sessions?${q}`).set('Content-Type', 'text/plain').send(JSON.stringify({ sessions: list.slice(i, i + 100) }));
      expect(res.status).toBe(202);
    }
  }

  it('accepts session updates and dedupes (sid, status)', async () => {
    const s = { sid: crypto.randomUUID(), status: 'started', release: '0.9.0' };
    const first = await request(app).post(`/api/ingest/sessions?${q}`).send({ sessions: [s] });
    const again = await request(app).post(`/api/ingest/sessions?${q}`).send({ sessions: [s] });
    expect(first.body.data.accepted).toBe(1);
    expect(again.body.data).toMatchObject({ accepted: 0, duplicates: 1 });
    expect((await request(app).post(`/api/ingest/sessions?${q}`).send({ sessions: [{ sid: 'x', status: 'started', release: '1' }] })).status).toBe(422);
    // "did": null (no user yet) must be accepted
    const nullDid = await request(app).post(`/api/ingest/sessions?${q}`).send({ sessions: [{ sid: crypto.randomUUID(), status: 'started', release: '0.9.0', did: null }] });
    expect(nullDid.status).toBe(202);
  });

  it('reports crash-free %, users, error events and flags the bad release', async () => {
    await sendSessions(sessions('1.0.0', 100, 1));        // 99% crash-free
    await new Promise((r) => setTimeout(r, 5));            // 1.1.0 is first seen later
    await sendSessions(sessions('1.1.0', 100, 10));       // 90% crash-free
    const ev = (release, msg) => ({ event_id: crypto.randomUUID(), message: msg, type: 'Error', release, environment: 'production', user: { id_hash: 'u1' } });
    await request(app).post(`/api/ingest/events?${q}`).send({ events: [ev('1.0.0', 'old bug'), ev('1.1.0', 'old bug'), ev('1.1.0', 'brand new bug')] });
    await getEventQueue().drain();

    const res = await auth(request(app).get(`/api/projects/${project._id}/releases`));
    expect(res.status).toBe(200);
    const [r11, r10] = res.body.data.releases.filter((r) => r.release.startsWith('1.'));
    expect(r11).toMatchObject({ release: '1.1.0', started: 100, crashed: 10, crashFreeRate: 0.9, errorEvents: 2, newIssues: 1, previous: '1.0.0' });
    expect(r10).toMatchObject({ release: '1.0.0', started: 100, crashFreeRate: 0.99, newIssues: 1 });
    expect(r11.users).toBe(31); // 30 session users + the event user
    expect(r11.flags.map((f) => f.type)).toEqual(expect.arrayContaining(['new_issues', 'crash_free_drop']));
    expect(r11.isRegression).toBe(true);
  });

  it('compares two releases and lists issues new in the second', async () => {
    const res = await auth(request(app).get(`/api/projects/${project._id}/releases/compare?a=1.0.0&b=1.1.0`));
    expect(res.status).toBe(200);
    expect(res.body.data.delta.crashFreeRate).toBeCloseTo(-0.09);
    expect(res.body.data.newInB.map((i) => i.title)).toEqual(['brand new bug']);
    expect((await auth(request(app).get(`/api/projects/${project._id}/releases/compare?a=1.0.0`))).status).toBe(400);
  });

  it('stores a priority on issues and recomputes it periodically', async () => {
    const { issues } = await store.listIssues(project._id, { status: 'all', sort: 'priority' });
    expect(issues[0].priority).toBeGreaterThan(0);
    const r = await recomputePriorities();
    expect(r.checked).toBeGreaterThan(0);
  });
});
