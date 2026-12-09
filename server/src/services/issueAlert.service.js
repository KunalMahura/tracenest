'use strict';

/**
 * Issue alert rules, evaluated in the worker after every grouped error event
 * (EVENTS.ISSUE_EVENT from eventProcessor.js).
 *
 *   new_issue          isNew
 *   regression         isRegression (a resolved issue came back)
 *   issue_spike        events of THIS issue in the last windowMinutes >= threshold
 *   new_release_errors a release's first event was < windowMinutes ago and it
 *                      already has >= threshold error events ("bad deploy")
 *
 * Counting uses Redis, not MongoDB queries, so evaluation is O(1) per event:
 *   spike:<issueId>:<minute>       per-minute counters (sliding window = sum of last N)
 *   relfirst:<projectId>:<release> when a release was first seen (SET NX)
 *   relerr:<projectId>:<release>   error events in that release
 *
 * Anti-spam: before firing, SET NX on alertcd:<rule>:<issue|release> with a
 * TTL of cooldownMinutes. Only the worker that wins the SET sends the alert,
 * so parallel workers can't double-send, and a flapping issue alerts at most
 * once per cooldown.
 */

const { getRedis } = require('../config/redis');
const { getStore } = require('../storage');
const { appEvents, EVENTS } = require('../utils/events');
const { deliverAlert } = require('./notifier.service');
const logger = require('../utils/logger');

const ISSUE_TYPES = new Set(['new_issue', 'issue_spike', 'regression', 'new_release_errors']);
const RULE_CACHE_MS = 30 * 1000;
const DAY = 24 * 3600;

const ruleCache = new Map(); // projectId → { rules, expires }

async function getIssueRules(projectId) {
  const hit = ruleCache.get(projectId);
  if (hit && hit.expires > Date.now()) return hit.rules;
  const rules = (await getStore().listAlertRules(projectId)).filter((r) => ISSUE_TYPES.has(r.conditionType));
  ruleCache.set(projectId, { rules, expires: Date.now() + RULE_CACHE_MS });
  return rules;
}

function clearRuleCache() { ruleCache.clear(); }

const minuteNow = () => Math.floor(Date.now() / 60000);

/** Sliding-window count: sum of the per-minute buckets for the last `minutes` minutes. */
async function spikeCount(redis, issueId, minutes) {
  const now = minuteNow();
  const keys = Array.from({ length: minutes }, (_, i) => `spike:${issueId}:${now - i}`);
  const vals = await redis.mget(keys);
  return vals.reduce((sum, v) => sum + (Number(v) || 0), 0);
}

/** Records the event in the counters and returns what the rules need. */
async function updateCounters(redis, projectId, issue, event) {
  const minuteKey = `spike:${issue._id}:${minuteNow()}`;
  const pipe = redis.multi().incr(minuteKey).expire(minuteKey, DAY + 60);
  if (event.release) {
    const first = `relfirst:${projectId}:${event.release}`;
    const errs = `relerr:${projectId}:${event.release}`;
    pipe.set(first, Date.now(), 'EX', 30 * DAY, 'NX').get(first).incr(errs).expire(errs, 30 * DAY);
  }
  const res = await pipe.exec();
  if (!event.release) return {};
  return { releaseFirstSeen: Number(res[3][1]), releaseErrors: Number(res[4][1]) };
}

/**
 * Decides which rules fire for one event and sends them.
 * @returns {Promise<object[]>} fired alerts (for tests)
 */
async function evaluateIssueEvent({ projectId, issue, event, isNew, isRegression }, opts = {}) {
  if (issue.status === 'ignored') return []; // the owner said "don't tell me about this"
  const redis = getRedis();
  const rules = await getIssueRules(String(projectId));
  const counters = await updateCounters(redis, projectId, issue, event);
  if (!rules.length) return [];

  const fired = [];
  for (const rule of rules) {
    if (rule.environment && rule.environment !== event.environment) continue;

    let message = null;
    let dedupeKey = `alertcd:${rule._id}:${issue._id}`;
    let value;

    switch (rule.conditionType) {
      case 'new_issue':
        if (isNew) message = `New issue: ${issue.title}`;
        break;
      case 'regression':
        if (isRegression) message = `Regression: resolved issue is back${event.release ? ` in ${event.release}` : ''}: ${issue.title}`;
        break;
      case 'issue_spike': {
        const window = Math.min(rule.windowMinutes || 5, 1440);
        value = await spikeCount(redis, issue._id, window);
        if (value >= rule.threshold) message = `Spike: ${value} events in ${window} min: ${issue.title}`;
        break;
      }
      case 'new_release_errors': {
        if (!event.release || !counters.releaseFirstSeen) break;
        const ageMin = (Date.now() - counters.releaseFirstSeen) / 60000;
        value = counters.releaseErrors;
        if (ageMin <= (rule.windowMinutes || 60) && value >= (rule.threshold || 1)) {
          message = `New release ${event.release} has ${value} error event(s) in its first ${Math.ceil(ageMin)} min`;
          dedupeKey = `alertcd:${rule._id}:rel:${event.release}`; // once per release, not per issue
        }
        break;
      }
      default:
    }
    if (!message) continue;

    const ttl = rule.conditionType === 'new_release_errors' ? 30 * DAY : Math.max(60, (rule.cooldownMinutes ?? 30) * 60);
    const won = await redis.set(dedupeKey, '1', 'EX', ttl, 'NX');
    if (won !== 'OK') continue; // in cooldown, or another worker already sent it

    const alert = await getStore().createAlert({
      projectId, ruleId: rule._id, ruleName: rule.name, kind: rule.conditionType,
      message: message.slice(0, 500), value, threshold: rule.threshold,
      issueId: issue._id, release: event.release,
    });
    await getStore().markIssueAlerted(issue._id);
    appEvents.emit(EVENTS.ALERT_TRIGGERED, { alert, rule: { _id: rule._id, name: rule.name, conditionType: rule.conditionType } });
    logger.warn(`🚨 ALERT [${rule.name}]: ${message}`);

    const delivery = deliverAlert({ alert, rule, issue, release: event.release, httpOpts: opts.httpOpts })
      .catch((err) => logger.error(`[alerts] delivery failed: ${err.message}`));
    if (opts.awaitDelivery) await delivery;
    fired.push(alert);
  }
  return fired;
}

/** Worker wiring: evaluate after every grouped event. */
function registerIssueAlertListener() {
  appEvents.on(EVENTS.ISSUE_EVENT, (payload) => {
    evaluateIssueEvent(payload).catch((err) => logger.error(`[alerts] issue rule evaluation failed: ${err.message}`));
  });
}

module.exports = { evaluateIssueEvent, registerIssueAlertListener, clearRuleCache, spikeCount };
