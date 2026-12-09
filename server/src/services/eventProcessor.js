'use strict';

/**
 * Event processor: runs in the worker for every queued batch of error events.
 *
 *   raw event → parse stack → source-map frames → fingerprint → store (group into issue)
 *             → emit ISSUE_EVENT (alerting in Phase 3, live feed)
 *
 * Delivery is "at least once": if a job fails half-way, BullMQ retries it.
 * To avoid counting an event twice on a retry, retry attempts first check
 * whether the event was already stored and skip it.
 */

const { getStore } = require('../storage');
const { parseStack, computeFingerprint } = require('./fingerprint');
const { resolveFrames } = require('./sourcemap.service');
const { appEvents, EVENTS } = require('../utils/events');
const logger = require('../utils/logger');

const slim = (i) => ({ _id: i._id, title: i.title, culprit: i.culprit, status: i.status, count: i.count, usersAffected: i.usersAffected, lastSeen: i.lastSeen, level: i.level });

/** Maps the SDK's wire format (snake_case) to our stored Event document. */
function toEventDoc(raw, frames) {
  return {
    eventId:     raw.event_id,
    timestamp:   raw.timestamp ? new Date(raw.timestamp) : new Date(),
    level:       raw.level || 'error',
    platform:    raw.platform,
    message:     raw.message,
    type:        raw.type,
    stack:       raw.stack,
    frames,
    mechanism:   raw.mechanism,
    url:         raw.url,
    release:     raw.release,
    environment: raw.environment,
    userHash:    raw.user && raw.user.id_hash,
    traceId:     raw.trace_id || (raw.contexts && raw.contexts.trace && raw.contexts.trace.trace_id),
    context:     raw.context,
    tags:        raw.tags,
    extra:       raw.extra,
    breadcrumbs: raw.breadcrumbs,
    sdk:         raw.sdk,
  };
}

/** Processes a single event. Exported for tests. */
async function processEvent(projectId, raw) {
  const frames = await resolveFrames(projectId, raw.release, parseStack(raw.stack));
  const group = computeFingerprint({ type: raw.type, message: raw.message, frames, fingerprint: raw.fingerprint });
  const event = toEventDoc(raw, frames);

  const { issue, isNew, isRegression } = await getStore().recordEvent(projectId, event, group);
  appEvents.emit(EVENTS.ISSUE_EVENT, { projectId: String(projectId), issue, event, isNew, isRegression });
  if (isNew || isRegression) {
    // Slim, bridged to the API process over Redis → live feed (SSE)
    appEvents.emit(EVENTS.ISSUE_UPDATE, { projectId: String(projectId), kind: isNew ? 'new' : 'regression', issue: slim(issue) });
  }
  return { issue, isNew, isRegression, fingerprint: group.fingerprint };
}

/**
 * BullMQ / memory-queue job handler.
 * @param {{ data: { projectId: string, events: object[] }, attemptsMade?: number }} job
 */
async function processEventJob(job) {
  const { projectId, events } = job.data;
  const store = getStore();
  let processed = 0;

  for (const raw of events || []) {
    if (job.attemptsMade > 0 && await store.getEvent(projectId, raw.event_id)) continue; // done in an earlier attempt
    try {
      await processEvent(projectId, raw);
      processed++;
    } catch (err) {
      // Infrastructure errors (DB down) → rethrow so the whole job is retried.
      // Anything else is a problem with this one event → log and skip it,
      // so one malformed event can't block the rest of the batch forever.
      if (isInfrastructureError(err)) throw err;
      logger.error(`[events] dropped event ${raw.event_id}: ${err.message}`);
    }
  }
  logger.debug(`[events] processed ${processed}/${(events || []).length} events for project ${projectId}`);
  return { processed };
}

function isInfrastructureError(err) {
  return /Mongo(Network|ServerSelection|NotConnected)Error|ECONNREFUSED|ETIMEDOUT|buffering timed out/i.test(`${err.name} ${err.message}`);
}

module.exports = { processEvent, processEventJob, toEventDoc };
