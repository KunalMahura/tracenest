'use strict';

/**
 * In-memory store with the same interface and the same grouping rules as
 * mongoStore.js. Used by tests (STORAGE=memory) so the ingestion pipeline,
 * grouping, regressions and alert rules can be tested without MongoDB.
 * Not for production: data lives in one process and is lost on restart.
 */

const crypto = require('crypto');
const { escapeRegex } = require('./index');

const newId = () => crypto.randomBytes(12).toString('hex'); // ObjectId-shaped

function createMemoryStore() {
  const projects = new Map();   // id → project
  const issues = new Map();     // id → issue
  const events = [];
  const sourceMaps = new Map(); // `${projectId}|${release}|${file}` → doc
  const issueUsers = new Map(); // issueId → Set(userHash)
  const rules = [];
  const alerts = [];
  const deliveries = [];
  const logs = [];
  const releases = new Map();   // `${projectId}|${version}` → release
  const health = new Map();     // `${projectId}|${release}|${env}|${hourIso}` → counters
  const releaseUsers = new Map();
  const aiCache = new Map();

  const byFingerprint = (projectId, fp) =>
    [...issues.values()].find((i) => String(i.projectId) === String(projectId) && i.fingerprint === fp);

  return {
    // ── test helpers (not part of the interface) ──────────────────
    _addProject(p) {
      const project = { _id: newId(), allowedOrigins: [], dailyLogQuota: 10000, isActive: true, ...p };
      projects.set(String(project._id), project);
      return project;
    },
    _addRule(r) {
      const rule = { _id: newId(), enabled: true, emailEnabled: true, emailTo: [], cooldownMinutes: 30, environment: '', webhookSecret: 'test-secret', ...r };
      rules.push(rule);
      return rule;
    },
    _addLog(l) { const log = { _id: newId(), timestamp: new Date(), level: 'info', ...l }; logs.push(log); return log; },
    _all: { projects, issues, events, sourceMaps, rules, alerts, deliveries, logs },

    // ── interface ─────────────────────────────────────────────────
    async getProjectForIngest(projectId, publicKey) {
      const p = projects.get(String(projectId));
      return p && p.isActive && p.publicKey === publicKey ? p : null;
    },

    async getOwnedProject(projectId, userId) {
      const p = projects.get(String(projectId));
      return p && String(p.userId) === String(userId) ? p : null;
    },

    async recordEvent(projectId, event, group) {
      const now = new Date();
      let issue = byFingerprint(projectId, group.fingerprint);
      let isNew = false, isRegression = false;

      if (!issue) {
        isNew = true;
        issue = {
          _id: newId(), projectId: String(projectId), fingerprint: group.fingerprint,
          title: group.title, culprit: group.culprit, type: event.type || 'Error',
          platform: event.platform || '', status: 'open', count: 0, usersAffected: 0,
          firstSeen: now, firstRelease: event.release, releases: [], environments: [], priority: 0,
        };
        issues.set(issue._id, issue);
      }
      issue.count += 1;
      issue.lastSeen = now;
      issue.lastEventId = event.eventId;
      issue.level = event.level || 'error';
      if (event.release) {
        issue.lastRelease = event.release;
        if (!issue.releases.includes(event.release)) issue.releases.push(event.release);
      }
      if (event.environment && !issue.environments.includes(event.environment)) issue.environments.push(event.environment);

      if (issue.status === 'resolved') {
        issue.status = 'open';
        issue.regressedAt = now;
        delete issue.resolvedAt;
        isRegression = true;
      }
      if (event.userHash) {
        if (!issueUsers.has(issue._id)) issueUsers.set(issue._id, new Set());
        issueUsers.get(issue._id).add(event.userHash);
        issue.usersAffected = issueUsers.get(issue._id).size;
      }

      if (!events.some((e) => String(e.projectId) === String(projectId) && e.eventId === event.eventId)) {
        events.push({ ...event, _id: newId(), projectId: String(projectId), issueId: issue._id, fingerprint: group.fingerprint, receivedAt: now });
      }
      return { issue: { ...issue }, isNew, isRegression };
    },

    async listIssues(projectId, { status, query, sort = 'lastSeen', limit = 25, skip = 0, release } = {}) {
      const rx = query ? new RegExp(escapeRegex(query), 'i') : null;
      const key = { lastSeen: 'lastSeen', firstSeen: 'firstSeen', count: 'count', users: 'usersAffected', priority: 'priority' }[sort] || 'lastSeen';
      const all = [...issues.values()]
        .filter((i) => String(i.projectId) === String(projectId))
        .filter((i) => !status || status === 'all' || i.status === status)
        .filter((i) => !release || i.releases.includes(release))
        .filter((i) => !rx || rx.test(i.title) || rx.test(i.culprit))
        .sort((a, b) => (b[key] > a[key] ? 1 : b[key] < a[key] ? -1 : 0));
      return { issues: all.slice(skip, skip + limit).map((i) => ({ ...i })), total: all.length };
    },

    async getIssue(projectId, issueId) {
      const i = issues.get(String(issueId));
      return i && String(i.projectId) === String(projectId) ? { ...i } : null;
    },

    async updateIssue(projectId, issueId, patch) {
      const i = issues.get(String(issueId));
      if (!i || String(i.projectId) !== String(projectId)) return null;
      Object.assign(i, patch);
      if (patch.status === 'resolved') i.resolvedAt = new Date();
      else if (patch.status) delete i.resolvedAt;
      return { ...i };
    },

    async listEvents(projectId, issueId, { limit = 20 } = {}) {
      return events
        .filter((e) => String(e.projectId) === String(projectId) && String(e.issueId) === String(issueId))
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .slice(0, limit);
    },

    async getEvent(projectId, eventId) {
      return events.find((e) => String(e.projectId) === String(projectId) && e.eventId === eventId) || null;
    },

    async saveSourceMap({ projectId, release, file, gz, size }) {
      const doc = { _id: newId(), projectId: String(projectId), release, file, gz, size, updatedAt: new Date() };
      sourceMaps.set(`${projectId}|${release}|${file}`, doc);
      const { gz: _omit, ...meta } = doc;
      return meta;
    },

    async findSourceMap(projectId, release, files) {
      for (const f of files) {
        const d = sourceMaps.get(`${projectId}|${release}|${f}`);
        if (d) return d;
      }
      return null;
    },

    async listAlertRules(projectId) {
      return rules.filter((r) => String(r.projectId) === String(projectId) && r.enabled);
    },
    async getProjectOwner(projectId) {
      const p = projects.get(String(projectId));
      return p ? { email: p.ownerEmail || 'owner@test-tracenest.com', name: 'Owner', projectName: p.name } : null;
    },
    async createAlert(doc) {
      const a = { _id: newId(), resolved: false, createdAt: new Date(), ...doc };
      alerts.push(a);
      return a;
    },
    async recordDelivery(doc) {
      const d = { _id: newId(), createdAt: new Date(), ...doc };
      deliveries.push(d);
      return d;
    },
    async listDeliveries(projectId) {
      return deliveries.filter((d) => String(d.projectId) === String(projectId)).reverse();
    },
    async findLogsByTraceIds(projectId, traceIds, { limit = 200 } = {}) {
      return logs.filter((l) => String(l.projectId) === String(projectId) && traceIds.includes(l.traceId))
        .sort((a, b) => a.timestamp - b.timestamp).slice(0, limit);
    },

    async trackReleaseActivity(projectId, { release, environment = '', inc, userHash, at = new Date() }) {
      if (!release) return;
      const { hourBucket } = require('../services/releaseHealth');
      const hk = `${projectId}|${release}|${environment}|${hourBucket(at).toISOString()}`;
      const h = health.get(hk) || { projectId: String(projectId), release, environment, started: 0, errored: 0, crashed: 0, errorEvents: 0, newIssues: 0 };
      for (const [k, v] of Object.entries(inc)) h[k] = (h[k] || 0) + v;
      health.set(hk, h);
      const rk = `${projectId}|${release}`;
      const r = releases.get(rk) || { projectId: String(projectId), version: release, firstSeen: at, lastSeen: at, environments: [], users: 0 };
      if (at > r.lastSeen) r.lastSeen = at;
      if (environment && !r.environments.includes(environment)) r.environments.push(environment);
      if (userHash) {
        if (!releaseUsers.has(rk)) releaseUsers.set(rk, new Set());
        releaseUsers.get(rk).add(userHash);
        r.users = releaseUsers.get(rk).size;
      }
      releases.set(rk, r);
    },
    async getLatestRelease(projectId) {
      const list = [...releases.values()].filter((r) => r.projectId === String(projectId)).sort((a, b) => b.firstSeen - a.firstSeen);
      return list[0] ? list[0].version : null;
    },
    async listReleaseStats(projectId, { environment, limit = 30 } = {}) {
      const list = [...releases.values()].filter((r) => r.projectId === String(projectId)).sort((a, b) => b.firstSeen - a.firstSeen).slice(0, limit);
      return list.map((r) => {
        const sums = { started: 0, errored: 0, crashed: 0, errorEvents: 0, newIssues: 0 };
        for (const h of health.values()) {
          if (h.projectId !== String(projectId) || h.release !== r.version || (environment && h.environment !== environment)) continue;
          for (const k of Object.keys(sums)) sums[k] += h[k] || 0;
        }
        const regressedIssues = [...issues.values()].filter((i) => String(i.projectId) === String(projectId) && i.lastRelease === r.version && i.regressedAt && i.status === 'open').length;
        return { release: r.version, firstSeen: r.firstSeen, lastSeen: r.lastSeen, environments: r.environments, users: r.users, ...sums, regressedIssues };
      });
    },
    async listReleaseIssues(projectId, release) {
      const mine = [...issues.values()].filter((i) => String(i.projectId) === String(projectId));
      return {
        newIssues: mine.filter((i) => i.firstRelease === release),
        regressed: mine.filter((i) => i.lastRelease === release && i.regressedAt && i.status === 'open'),
      };
    },
    async updateIssuePriority(issueId, priority) {
      const i = issues.get(String(issueId));
      if (i) i.priority = priority;
    },
    async listActiveIssues() {
      return [...issues.values()].filter((i) => i.status === 'open');
    },

    async getAiAnalysis(projectId, fingerprint) {
      return aiCache.get(`${projectId}|${fingerprint}`) || null;
    },
    async saveAiAnalysis(doc) {
      const saved = { ...doc, createdAt: new Date() };
      aiCache.set(`${doc.projectId}|${doc.fingerprint}`, saved);
      return saved;
    },

    async markIssueAlerted(issueId) {
      const i = issues.get(String(issueId));
      if (i) i.lastAlertAt = new Date();
    },

    async listSourceMaps(projectId, release) {
      return [...sourceMaps.values()]
        .filter((d) => String(d.projectId) === String(projectId) && d.release === release)
        .map(({ gz: _gz, ...meta }) => meta);
    },
  };
}

module.exports = { createMemoryStore };
