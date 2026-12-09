'use strict';

/**
 * Notifier: sends one fired alert to every channel configured on its rule.
 *
 *   email   → the PROJECT OWNER (always, unless the rule turns email off)
 *             + any extra addresses on the rule          (Nodemailer / SMTP)
 *   slack   → Slack incoming-webhook URL                  (safeFetch)
 *   webhook → any URL, JSON body signed with HMAC-SHA256  (safeFetch)
 *
 * Every channel is retried with exponential backoff (0.5 s, 2 s, 8 s) on
 * network errors / 429 / 5xx, never on other 4xx or SSRF blocks, and every
 * outcome is written to the delivery log (AlertDelivery).
 *
 * Channels are independent: a broken Slack URL never stops the email.
 */

const crypto = require('crypto');
const nodemailer = require('nodemailer');
const env = require('../config/env');
const logger = require('../utils/logger');
const { safeFetch } = require('../utils/safeFetch');
const { getStore } = require('../storage');

const RETRY_DELAYS_MS = [500, 2000, 8000];

// ── Email transport ────────────────────────────────────────────────

let mailTransport = null;

/** SMTP from env (SMTP_URL, or SMTP_HOST/PORT/USER/PASS). null when not configured. */
function getMailTransport() {
  if (mailTransport !== null) return mailTransport;
  if (process.env.SMTP_URL) mailTransport = nodemailer.createTransport(process.env.SMTP_URL);
  else if (process.env.SMTP_HOST) {
    mailTransport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  } else mailTransport = false;
  return mailTransport;
}

/** Tests: inject a transport (e.g. nodemailer jsonTransport). */
function setMailTransport(t) { mailTransport = t; }

// ── Helpers ────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs fn up to delays.length + 1 times.
 * fn returns { status } (HTTP) or nothing (email); throwing counts as a network error.
 * @returns {{ ok: boolean, attempts: number, statusCode?: number, error?: string }}
 */
async function withRetry(fn, delays = RETRY_DELAYS_MS) {
  let last = {};
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      const res = await fn();
      const status = res && res.status;
      if (status === undefined || (status >= 200 && status < 300)) return { ok: true, attempts: attempt, statusCode: status };
      last = { statusCode: status, error: `HTTP ${status}` };
      if (status < 500 && status !== 429) break; // 4xx: our request is wrong; retrying won't help
    } catch (err) {
      last = { error: err.message };
      if (err.retryable === false) break;        // e.g. blocked by the SSRF guard
    }
    if (attempt > delays.length) break;
    await sleep(delays[attempt - 1]);
  }
  return { ok: false, attempts: attempt, ...last };
}

/** "https://hooks.slack.com/services/T0/B0/abc123" → "https://hooks.slack.com/…/c123" (no secrets in logs/UI). */
function maskUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/…${u.pathname.slice(-4)}`;
  } catch (_) { return 'invalid-url'; }
}

/**
 * HMAC signature so the receiver can verify the request came from TraceNest
 * and wasn't modified or replayed:
 *   X-TraceNest-Signature: sha256=hex( HMAC_SHA256(secret, `${timestamp}.${body}`) )
 * Receivers should recompute it, compare with crypto.timingSafeEqual, and
 * reject timestamps older than 5 minutes.
 */
function sign(secret, timestamp, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret || '').update(`${timestamp}.${body}`).digest('hex');
}

function issueUrl(issueId) {
  const base = env.DASHBOARD_URL || 'http://localhost:5173';
  return issueId ? `${base}/issues/${issueId}` : `${base}/alerts`;
}

/** Rule as sent to webhooks/UI: never includes the webhook secret. */
function publicRule(rule) {
  const { webhookSecret: _secret, ...rest } = rule.toObject ? rule.toObject() : rule;
  return rest;
}

// ── Channels ───────────────────────────────────────────────────────

async function sendEmail({ to, subject, text }) {
  const transport = getMailTransport();
  if (!transport) {
    logger.info(`[alerts] email (SMTP not configured) to=${to.join(',')} subject="${subject}"`);
    return { skipped: true, error: 'SMTP not configured (set SMTP_URL or SMTP_HOST)' };
  }
  return withRetry(async () => {
    await transport.sendMail({ from: process.env.SMTP_FROM || 'TraceNest <alerts@tracenest.dev>', to: to.join(', '), subject, text });
  }, [1000, 4000]);
}

async function sendSlack(url, text, httpOpts) {
  return withRetry(() => safeFetch(url, {
    ...httpOpts,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  }));
}

async function sendWebhook(url, secret, payload, httpOpts) {
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  return withRetry(() => safeFetch(url, {
    ...httpOpts,
    headers: {
      'Content-Type': 'application/json',
      'X-TraceNest-Event': `alert.${payload.kind}`,
      'X-TraceNest-Delivery': payload.id,
      'X-TraceNest-Timestamp': String(ts),
      'X-TraceNest-Signature': sign(secret, ts, body),
    },
    body,
  }));
}

// ── Public API ─────────────────────────────────────────────────────

/**
 * Sends a fired alert to every channel of its rule and logs each delivery.
 * @param {{ alert: object, rule: object, issue?: object, release?: string, httpOpts?: object }} p
 *   httpOpts is passed to safeFetch (tests use { allowPrivate: true } for a local receiver)
 * @returns {Promise<object[]>} delivery records
 */
async function deliverAlert({ alert, rule, issue, release, httpOpts }) {
  const store = getStore();
  const owner = await store.getProjectOwner(alert.projectId);
  const projectName = (owner && owner.projectName) || 'your project';
  const link = issueUrl(issue && issue._id);
  const subject = `[TraceNest] ${projectName}: ${alert.message}`.slice(0, 200);
  const text = [
    alert.message,
    issue ? `\n${issue.title}\n${issue.culprit || ''}\nEvents: ${issue.count}  Users: ${issue.usersAffected || 0}` : '',
    release ? `Release: ${release}` : '',
    `\nOpen in TraceNest: ${link}`,
    `\nRule: ${rule.name}`,
  ].filter(Boolean).join('\n');

  const jobs = [];
  const base = { projectId: alert.projectId, alertId: alert._id, ruleId: rule._id };
  const started = Date.now();
  const log = (channel, target, r) => store.recordDelivery({
    ...base, channel, target,
    status: r.skipped ? 'skipped' : r.ok ? 'success' : 'failed',
    attempts: r.attempts || (r.skipped ? 0 : 1), statusCode: r.statusCode, error: r.error, durationMs: Date.now() - started,
  });

  if (rule.emailEnabled !== false) {
    const to = [...new Set([owner && owner.email, ...(rule.emailTo || [])].filter(Boolean))];
    if (to.length) jobs.push(sendEmail({ to, subject, text }).then((r) => log('email', to.join(', '), r)));
  }
  if (rule.slackWebhookUrl) {
    jobs.push(sendSlack(rule.slackWebhookUrl, `:rotating_light: *${projectName}*: ${alert.message}\n<${link}|Open in TraceNest>`, httpOpts)
      .then((r) => log('slack', maskUrl(rule.slackWebhookUrl), r)));
  }
  if (rule.webhookUrl) {
    const payload = {
      id: crypto.randomUUID(),
      kind: alert.kind || rule.conditionType,
      project: { id: String(alert.projectId), name: projectName },
      rule: publicRule(rule),           // `rule` + `alert` kept for 1.x webhook consumers
      alert,
      issue: issue ? { id: String(issue._id), title: issue.title, culprit: issue.culprit, count: issue.count, usersAffected: issue.usersAffected, status: issue.status, url: link } : undefined,
      release,
      timestamp: new Date().toISOString(),
    };
    jobs.push(sendWebhook(rule.webhookUrl, rule.webhookSecret, payload, httpOpts).then((r) => log('webhook', maskUrl(rule.webhookUrl), r)));
  }

  const results = await Promise.allSettled(jobs);
  results.filter((r) => r.status === 'rejected').forEach((r) => logger.error(`[alerts] delivery log failed: ${r.reason && r.reason.message}`));
  return results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}

module.exports = { deliverAlert, sign, maskUrl, withRetry, setMailTransport, publicRule };
