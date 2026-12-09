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
      let res;
      try {
        res = await Issue.findOneAndUpdate(filter, update, { upsert: true, new: true, includeResultMetadata: true, lean: true });
      } catch (err) {
        // Two workers inserted the same new fingerprint at the same moment:
        // the unique index rejected one. Retrying turns it into a normal update.
        if (err.code !== 11000) throw err;
        res = await Issue.findOneAndUpdate(filter, update, { upsert: true, new: true, includeResultMetadata: true, lean: true });
      }
      let issue = res.value;
      const isNew = !res.lastErrorObject.updatedExisting;

      let isRegression = false;
      if (issue.status === 'resolved') {
        const r = await Issue.updateOne(
          { _id: issue._id, status: 'resolved' },
          { $set: { status: 'open', regressedAt: now }, $unset: { resolvedAt: 1 } }
        );
        isRegression = r.modifiedCount === 1;
        issue = { ...issue, status: 'open', regressedAt: now };
      }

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

    async markIssueAlerted(issueId) {
      if (isId(issueId)) await Issue.updateOne({ _id: issueId }, { $set: { lastAlertAt: new Date() } });
    },
  };
}

module.exports = { createMongoStore };
