'use strict';

/**
 * Issue alert rules + notification channels.
 * Memory store, real Redis, a local HTTP server standing in for Slack and a
 * customer's webhook, and Nodemailer's JSON transport standing in for SMTP.
 */
process.env.STORAGE = 'memory';

const http = require('http');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { setStore } = require('../src/storage');
const { createMemoryStore } = require('../src/storage/memoryStore');
const { evaluateIssueEvent, clearRuleCache } = require('../src/services/issueAlert.service');
const { setMailTransport, sign, withRetry } = require('../src/services/notifier.service');
const { getRedis } = require('../src/config/redis');

const store = createMemoryStore();
setStore(store);

const sentMail = [];
setMailTransport({ sendMail: async (m) => { sentMail.push(m); return nodemailer.createTransport({ jsonTransport: true }).sendMail(m); } });

let receiver, base;
const received = [];
let failNext = 0;

beforeAll(async () => {
  receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (failNext > 0) { failNext--; res.writeHead(500).end(); return; }
      if (req.url === '/bad-request') { res.writeHead(400).end(); received.push({ url: req.url }); return; }
      received.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${receiver.address().port}`;
});
afterAll(async () => {
  await new Promise((r) => receiver.close(r));
  await getRedis().quit();
});

const opts = { httpOpts: { allowPrivate: true }, awaitDelivery: true }; // local receiver; production blocks 127.0.0.1
const newProject = () => store._addProject({ userId: 'u1', name: 'TEST_alerts', ownerEmail: 'owner@shop.test' });
const issue = (p, over = {}) => ({ _id: crypto.randomBytes(12).toString('hex'), projectId: p._id, title: 'TypeError: x', culprit: 'pay (src/pay.js)', count: 1, usersAffected: 1, status: 'open', ...over });
const event = (over = {}) => ({ eventId: crypto.randomUUID(), environment: 'production', ...over });

beforeEach(() => { clearRuleCache(); sentMail.length = 0; received.length = 0; });

describe('issue alert rules', () => {
  it('new_issue: emails the PROJECT OWNER once, plus extra recipients', async () => {
    const p = newProject();
    store._addRule({ projectId: p._id, name: 'New issue', conditionType: 'new_issue', emailTo: ['oncall@shop.test'] });
    const i = issue(p);
    const fired = await evaluateIssueEvent({ projectId: p._id, issue: i, event: event(), isNew: true, isRegression: false }, opts);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ kind: 'new_issue', issueId: i._id });
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0].to).toBe('owner@shop.test, oncall@shop.test');
    expect(sentMail[0].subject).toMatch(/New issue: TypeError: x/);
    expect(sentMail[0].text).toMatch(/\/issues\//);

    // Not new any more → no alert
    expect(await evaluateIssueEvent({ projectId: p._id, issue: i, event: event(), isNew: false, isRegression: false }, opts)).toHaveLength(0);
    const deliveries = await store.listDeliveries(p._id);
    expect(deliveries[0]).toMatchObject({ channel: 'email', status: 'success', attempts: 1 });
  });

  it('regression: fires, then respects the cooldown', async () => {
    const p = newProject();
    store._addRule({ projectId: p._id, name: 'Regression', conditionType: 'regression', cooldownMinutes: 60 });
    const i = issue(p);
    const args = { projectId: p._id, issue: i, event: event({ release: '2.0.0' }), isNew: false, isRegression: true };
    expect(await evaluateIssueEvent(args, opts)).toHaveLength(1);
    expect(await evaluateIssueEvent(args, opts)).toHaveLength(0); // same issue regresses again within 60 min
  });

  it('issue_spike: fires when N events land within M minutes, only once per cooldown', async () => {
    const p = newProject();
    store._addRule({ projectId: p._id, name: 'Spike', conditionType: 'issue_spike', threshold: 5, windowMinutes: 10, cooldownMinutes: 30 });
    const i = issue(p);
    const results = [];
    for (let n = 0; n < 8; n++) results.push((await evaluateIssueEvent({ projectId: p._id, issue: i, event: event(), isNew: n === 0, isRegression: false }, opts)).length);
    expect(results).toEqual([0, 0, 0, 0, 1, 0, 0, 0]); // 5th event crosses the threshold; then cooldown
  });

  it('new_release_errors: fires once per new release that starts throwing errors', async () => {
    const p = newProject();
    store._addRule({ projectId: p._id, name: 'Bad deploy', conditionType: 'new_release_errors', threshold: 2, windowMinutes: 60 });
    const rel = `3.0.${Date.now()}`;
    const fire = (i) => evaluateIssueEvent({ projectId: p._id, issue: i, event: event({ release: rel }), isNew: false, isRegression: false }, opts);
    expect(await fire(issue(p))).toHaveLength(0);
    const second = await fire(issue(p));
    expect(second).toHaveLength(1);
    expect(second[0].message).toMatch(new RegExp(`New release ${rel.replace(/\./g, '\\.')} has 2 error`));
    expect(await fire(issue(p))).toHaveLength(0); // already alerted for this release
  });

  it('ignored issues and other environments never alert', async () => {
    const p = newProject();
    store._addRule({ projectId: p._id, name: 'Prod only', conditionType: 'new_issue', environment: 'production' });
    expect(await evaluateIssueEvent({ projectId: p._id, issue: issue(p, { status: 'ignored' }), event: event(), isNew: true }, opts)).toHaveLength(0);
    expect(await evaluateIssueEvent({ projectId: p._id, issue: issue(p), event: event({ environment: 'staging' }), isNew: true }, opts)).toHaveLength(0);
  });
});

describe('channels: Slack and signed webhooks', () => {
  it('sends Slack text and an HMAC-signed webhook the receiver can verify', async () => {
    const p = newProject();
    const rule = store._addRule({ projectId: p._id, name: 'All channels', conditionType: 'new_issue', emailEnabled: false, slackWebhookUrl: `${base}/slack`, webhookUrl: `${base}/hook`, webhookSecret: 'shh-secret' });
    await evaluateIssueEvent({ projectId: p._id, issue: issue(p), event: event(), isNew: true }, opts);

    const slack = received.find((r) => r.url === '/slack');
    expect(JSON.parse(slack.body).text).toMatch(/New issue/);

    const hook = received.find((r) => r.url === '/hook');
    const ts = hook.headers['x-tracenest-timestamp'];
    // What a customer's server does to verify:
    const expected = sign('shh-secret', ts, hook.body);
    expect(crypto.timingSafeEqual(Buffer.from(hook.headers['x-tracenest-signature']), Buffer.from(expected))).toBe(true);
    const payload = JSON.parse(hook.body);
    expect(payload).toMatchObject({ kind: 'new_issue', issue: { title: 'TypeError: x' } });
    expect(payload.rule.webhookSecret).toBeUndefined(); // the secret never leaves the server
    expect(hook.headers['x-tracenest-delivery']).toBe(payload.id);
    expect(rule.webhookSecret).toBe('shh-secret');
  });

  it('retries a 5xx with backoff and logs the attempts', async () => {
    const p = newProject();
    store._addRule({ projectId: p._id, name: 'Retry', conditionType: 'new_issue', emailEnabled: false, webhookUrl: `${base}/hook` });
    failNext = 1;
    await evaluateIssueEvent({ projectId: p._id, issue: issue(p), event: event(), isNew: true }, opts);
    const [d] = await store.listDeliveries(p._id);
    expect(d).toMatchObject({ channel: 'webhook', status: 'success', attempts: 2 });
  });

  it('does not retry a 4xx; blocks private targets in production mode and logs the failure', async () => {
    const r = await withRetry(async () => ({ status: 400 }), [1, 1]);
    expect(r).toMatchObject({ ok: false, attempts: 1, statusCode: 400 });

    const p = newProject();
    store._addRule({ projectId: p._id, name: 'SSRF', conditionType: 'new_issue', emailEnabled: false, webhookUrl: 'http://169.254.169.254/latest/meta-data/' });
    await evaluateIssueEvent({ projectId: p._id, issue: issue(p), event: event(), isNew: true }, { awaitDelivery: true }); // no allowPrivate
    const [d] = await store.listDeliveries(p._id);
    expect(d).toMatchObject({ channel: 'webhook', status: 'failed', attempts: 1 });
    expect(d.error).toMatch(/Private|private/);
    expect(d.target).not.toMatch(/meta-data/); // targets are masked in the log
  });

  it('records email as "skipped" (not lost silently) when SMTP is not configured', async () => {
    setMailTransport(false);
    const p = newProject();
    store._addRule({ projectId: p._id, name: 'No SMTP', conditionType: 'new_issue' });
    await evaluateIssueEvent({ projectId: p._id, issue: issue(p), event: event(), isNew: true }, opts);
    const [d] = await store.listDeliveries(p._id);
    expect(d).toMatchObject({ channel: 'email', status: 'skipped' });
    expect(d.error).toMatch(/SMTP not configured/);
  });
});
