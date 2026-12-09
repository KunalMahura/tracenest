'use strict';

const mongoose = require('mongoose');
const Project   = require('../models/Project');
const Issue     = require('../models/Issue');
const Event     = require('../models/Event');
const SourceMap = require('../models/SourceMap');
const User      = require('../models/User');
const AlertRule = require('../models/AlertRule');
const Alert     = require('../models/Alert');
const Log       = require('../models/Log');
const Release   = require('../models/Release');
const ReleaseHealth = require('../models/ReleaseHealth');
const AiAnalysis = require('../models/AiAnalysis');
const { hourBucket } = require('../services/releaseHealth');
const AlertDelivery = require('../models/AlertDelivery');
const { getRedis } = require('../config/redis');
const { escapeRegex } = require('./index');

const SORTS = {
  lastSeen:  { lastSeen: -1 },
  firstSeen: { firstSeen: -1 },
  count:     { count: -1 },
  users:     { usersAffected: -1 },
  priority:  { priority: -1, lastSeen: -1 },
};

const isId = (id) => mongoose.isValidObjectId(id);

function createMongoStore() {
  return {
    async getProjectForIngest(projectId, publicKey) {
      if (!isId(projectId) || !publicKey) return null;
      return Project.findOne({ _id: projectId, publicKey, isActive: true })
        .select('_id userId name allowedOrigins dailyLogQuota dailyEventQuota')
        .lean();
    },

    async getOwnedProject(projectId, userId) {
      if (!isId(projectId)) return null;
      return Project.findOne({ _id: projectId, userId });
    },

    /**
     * Groups one event into its issue and stores it.
     *
     * Single atomic upsert: creates the issue if the fingerprint is new,
     * otherwise bumps count/lastSeen. `updatedExisting === false` tells us it
     * was just created (= "new issue" alert in Phase 3).
     *
     * Regression: if the issue was 'resolved', a second CONDITIONAL update flips
     * it back to 'open'. Only one worker can win that update (modifiedCount 1),
     * so a regression is reported exactly once even with parallel workers.
     */
    async recordEvent(projectId, event, group) {
      const now = new Date(); // server time, not the client's clock, for first/last seen
      const setOnInsert = {
        title: group.title, culprit: group.culprit, type: event.type || 'Error',
        platform: event.platform || '', firstSeen: now, status: 'open',
      };
      if (event.release) setOnInsert.firstRelease = event.release;

      const set = { lastSeen: now, lastEventId: event.eventId, level: event.level || 'error' };
      if (event.release) set.lastRelease = event.release;

      const addToSet = {};
      if (event.release) addToSet.releases = event.release;
      if (event.environment) addToSet.environments = event.environment;

      const update = { $inc: { count: 1 }, $set: set, $setOnInsert: setOnInsert };
      if (Object.keys(addToSet).length) update.$addToSet = addToSet;

      const filter = { projectId, fingerprint: group.fingerprint };
      // new:false returns the document as it was BEFORE this update:
      //   null              → the upsert just created it (a new issue)
      //   status 'resolved' → the bug came back (a regression)
      // This works the same on every Mongoose/driver version (unlike asking
      // for raw result metadata, which changed shape between versions).
      const opts = { upsert: true, new: false, lean: true };
      let prev;
      try {
        prev = await Issue.findOneAndUpdate(filter, update, opts);
      } catch (err) {
        // Two workers inserted the same new fingerprint at the same moment:
        // the unique index rejected one. Retrying turns it into a normal update.
        if (err.code !== 11000) throw err;
        prev = await Issue.findOneAndUpdate(filter, update, opts);
      }
      const isNew = !prev;

      let isRegression = false;
      if (prev && prev.status === 'resolved') {
        // Conditional update: only ONE worker can flip resolved → open.
        const r = await Issue.updateOne(
          { _id: prev._id, status: 'resolved' },
          { $set: { status: 'open', regressedAt: now }, $unset: { resolvedAt: 1 } }
        );
        isRegression = r.modifiedCount === 1;
      }

      // Read the issue as it is now (counters after this event, status after a regression).
      const issue = await Issue.findOne(filter).lean();

      // Distinct users per issue: Redis HyperLogLog = ~0.8% error using 12 KB,
      // no matter if 10 or 10 million users hit the bug.
      if (event.userHash) {
        const key = `hll:issue:${issue._id}`;
        const redis = getRedis();
        const [, , [, users]] = await redis.multi()
          .pfadd(key, event.userHash).expire(key, 90 * 24 * 3600).pfcount(key).exec();
        if (users !== issue.usersAffected) {
          await Issue.updateOne({ _id: issue._id }, { $set: { usersAffected: users } });
          issue.usersAffected = users;
        }
      }

      try {
        await Event.create({ ...event, projectId, issueId: issue._id, fingerprint: group.fingerprint, expiresAt: Event.makeExpiresAt() });
      } catch (err) {
        if (err.code !== 11000) throw err; // duplicate event_id that slipped past the Redis dedupe: ignore
      }
      return { issue, isNew, isRegression };
    },

    async listIssues(projectId, { status, query, sort = 'lastSeen', limit = 25, skip = 0, release } = {}) {
      const filter = { projectId };
      if (status && status !== 'all') filter.status = status;
      if (release) filter.releases = release;
      if (query) {
        const rx = new RegExp(escapeRegex(query), 'i');
        filter.$or = [{ title: rx }, { culprit: rx }];
      }
      const [issues, total] = await Promise.all([
        Issue.find(filter).sort(SORTS[sort] || SORTS.lastSeen).skip(skip).limit(limit).lean(),
        Issue.countDocuments(filter),
      ]);
      return { issues, total };
    },

    async getIssue(projectId, issueId) {
      if (!isId(issueId)) return null;
      return Issue.findOne({ _id: issueId, projectId }).lean();
    },

    async updateIssue(projectId, issueId, patch) {
      if (!isId(issueId)) return null;
      const update = { $set: { ...patch } };
      if (patch.status === 'resolved') update.$set.resolvedAt = new Date();
      if (patch.status && patch.status !== 'resolved') update.$unset = { resolvedAt: 1 };
      return Issue.findOneAndUpdate({ _id: issueId, projectId }, update, { new: true }).lean();
    },

    async listEvents(projectId, issueId, { limit = 20 } = {}) {
      if (!isId(issueId)) return [];
      return Event.find({ projectId, issueId }).sort({ timestamp: -1 }).limit(limit).lean();
    },

    async getEvent(projectId, eventId) {
      return Event.findOne({ projectId, eventId }).lean();
    },

    async saveSourceMap({ projectId, release, file, gz, size }) {
      return SourceMap.findOneAndUpdate(
        { projectId, release, file },
        { $set: { gz, size, expiresAt: SourceMap.makeExpiresAt() } },
        { upsert: true, new: true }
      ).select('-gz').lean();
    },

    async findSourceMap(projectId, release, files) {
      return SourceMap.findOne({ projectId, release, file: { $in: files } }).lean();
    },

    async listSourceMaps(projectId, release) {
      return SourceMap.find({ projectId, release }).select('-gz').sort({ file: 1 }).lean();
    },

    // ── Alerting (Phase 3) ──────────────────────────────────────────
    async listAlertRules(projectId) {
      return AlertRule.find({ projectId, enabled: true }).lean();
    },

    /** The person who gets alerts by default: the project's owner. */
    async getProjectOwner(projectId) {
      const p = await Project.findById(projectId).select('userId name').lean();
      if (!p) return null;
      const u = await User.findById(p.userId).select('email name').lean();
      return u ? { email: u.email, name: u.name, projectName: p.name } : null;
    },

    async createAlert(doc) {
      return (await Alert.create(doc)).toObject();
    },

    async recordDelivery(doc) {
      return AlertDelivery.create(doc);
    },

    async listDeliveries(projectId, { limit = 50 } = {}) {
      return AlertDelivery.find({ projectId }).sort({ createdAt: -1 }).limit(limit).lean();
    },

    // ── Trace correlation (Phase 4) ─────────────────────────────────
    async findLogsByTraceIds(projectId, traceIds, { limit = 200 } = {}) {
      if (!traceIds.length) return [];
      return Log.find({ projectId, traceId: { $in: traceIds } })
        .sort({ timestamp: 1 }).limit(limit)
        .select('timestamp level message method endpoint statusCode durationMs traceId meta stack').lean();
    },

    // ── Release health (Phase 5) ────────────────────────────────────
    /**
     * Counts activity for a release: one $inc on the hour's counter doc, plus
     * the Release record (first/last seen) and a HyperLogLog of distinct users.
     * @param {{ release, environment?, inc: object, userHash?, at? }} a
     */
    async trackReleaseActivity(projectId, { release, environment = '', inc, userHash, at = new Date() }) {
      if (!release) return;
      const hour = hourBucket(at);
      await ReleaseHealth.updateOne(
        { projectId, release, environment, hour },
        { $inc: inc, $setOnInsert: { expiresAt: new Date(hour.getTime() + 90 * 24 * 3600 * 1000) } },
        { upsert: true }
      );
      const update = { $setOnInsert: { firstSeen: at }, $max: { lastSeen: at } };
      if (environment) update.$addToSet = { environments: environment };
      if (userHash) {
        const key = `hll:release:${projectId}:${release}`;
        const [, , [, users]] = await getRedis().multi().pfadd(key, userHash).expire(key, 120 * 24 * 3600).pfcount(key).exec();
        update.$set = { users };
      }
      try {
        await Release.updateOne({ projectId, version: release }, update, { upsert: true });
      } catch (err) {
        if (err.code !== 11000) throw err; // concurrent first insert: the other worker created it
      }
    },

    async getLatestRelease(projectId) {
      const r = await Release.findOne({ projectId }).sort({ firstSeen: -1 }).select('version').lean();
      return r ? r.version : null;
    },

    /** Summed counters per release (+ Release metadata). */
    async listReleaseStats(projectId, { environment, limit = 30 } = {}) {
      const releases = await Release.find({ projectId }).sort({ firstSeen: -1 }).limit(limit).lean();
      if (!releases.length) return [];
      const match = { projectId: new mongoose.Types.ObjectId(String(projectId)), release: { $in: releases.map((r) => r.version) } };
      if (environment) match.environment = environment;
      const sums = await ReleaseHealth.aggregate([
        { $match: match },
        { $group: { _id: '$release', started: { $sum: '$started' }, errored: { $sum: '$errored' }, crashed: { $sum: '$crashed' }, errorEvents: { $sum: '$errorEvents' }, newIssues: { $sum: '$newIssues' } } },
      ]);
      const regressed = await Issue.aggregate([
        { $match: { projectId: match.projectId, regressedAt: { $exists: true }, status: 'open', lastRelease: { $in: match.release.$in } } },
        { $group: { _id: '$lastRelease', n: { $sum: 1 } } },
      ]);
      const byRel = Object.fromEntries(sums.map((s) => [s._id, s]));
      const regByRel = Object.fromEntries(regressed.map((s) => [s._id, s.n]));
      return releases.map((r) => {
        const s = byRel[r.version] || {};
        return {
          release: r.version, firstSeen: r.firstSeen, lastSeen: r.lastSeen, environments: r.environments, users: r.users || 0,
          started: s.started || 0, errored: s.errored || 0, crashed: s.crashed || 0, errorEvents: s.errorEvents || 0,
          newIssues: s.newIssues || 0, regressedIssues: regByRel[r.version] || 0,
        };
      });
    },

    /** Issues first seen in, and issues that regressed in, one release. */
    async listReleaseIssues(projectId, release, { limit = 50 } = {}) {
      const [newIssues, regressed] = await Promise.all([
        Issue.find({ projectId, firstRelease: release }).sort({ count: -1 }).limit(limit).lean(),
        Issue.find({ projectId, lastRelease: release, regressedAt: { $exists: true }, status: 'open' }).sort({ count: -1 }).limit(limit).lean(),
      ]);
      return { newIssues, regressed };
    },

    async updateIssuePriority(issueId, priority) {
      await Issue.updateOne({ _id: issueId }, { $set: { priority } });
    },

    /** Open issues seen in the last 7 days (for periodic priority recompute). */
    async listActiveIssues({ limit = 5000 } = {}) {
      return Issue.find({ status: 'open', lastSeen: { $gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) } })
        .select('projectId count usersAffected lastSeen releases regressedAt status level priority').limit(limit).lean();
    },

    // ── AI analysis cache (Phase 6) ─────────────────────────────────
    async getAiAnalysis(projectId, fingerprint) {
      return AiAnalysis.findOne({ projectId, fingerprint }).lean();
    },
    async saveAiAnalysis(doc) {
      return AiAnalysis.findOneAndUpdate(
        { projectId: doc.projectId, fingerprint: doc.fingerprint },
        { $set: { ...doc, expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000) } },
        { upsert: true, new: true }
      ).lean();
    },

    async markIssueAlerted(issueId) {
      if (isId(issueId)) await Issue.updateOne({ _id: issueId }, { $set: { lastAlertAt: new Date() } });
    },
  };
}

module.exports = { createMongoStore };
