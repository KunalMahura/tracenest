'use strict';

/**
 * Issues API (JWT + project ownership; mounted at /api/projects/:projectId/issues)
 *
 *   GET   /                     list issues  ?status=open|resolved|ignored|all &q= &sort= &release= &page= &limit=
 *   GET   /:issueId             issue + latest event (with source-mapped frames)
 *   GET   /:issueId/events      recent events of an issue
 *   PATCH /:issueId             { status: 'open' | 'resolved' | 'ignored' }
 */

const { getStore } = require('../storage');
const { appEvents, EVENTS } = require('../utils/events');
const ai = require('../services/ai.service');

async function listIssues(req, res, next) {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const { issues, total } = await getStore().listIssues(req.project._id, {
      status:  req.query.status || 'open',
      query:   req.query.q ? String(req.query.q).slice(0, 200) : undefined,
      sort:    req.query.sort,
      release: req.query.release,
      limit,
      skip: (page - 1) * limit,
    });
    res.json({ success: true, data: { issues, total, page, pages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

async function getIssue(req, res, next) {
  try {
    const store = getStore();
    const issue = await store.getIssue(req.project._id, req.params.issueId);
    if (!issue) return res.status(404).json({ success: false, error: 'Issue not found' });
    const [latest] = await store.listEvents(req.project._id, issue._id, { limit: 1 });
    res.json({ success: true, data: { issue, latestEvent: latest || null } });
  } catch (err) {
    next(err);
  }
}

async function listIssueEvents(req, res, next) {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const events = await getStore().listEvents(req.project._id, req.params.issueId, { limit });
    res.json({ success: true, data: { events } });
  } catch (err) {
    next(err);
  }
}

async function updateIssue(req, res, next) {
  try {
    const { status } = req.body;
    const issue = await getStore().updateIssue(req.project._id, req.params.issueId, { status });
    if (!issue) return res.status(404).json({ success: false, error: 'Issue not found' });
    appEvents.emit(EVENTS.ISSUE_UPDATE, { projectId: String(req.project._id), kind: 'status', issue: slim(issue) });
    res.json({ success: true, data: { issue } });
  } catch (err) {
    next(err);
  }
}

/** Small issue summary for the live feed (SSE). */
function slim(i) {
  return { _id: i._id, title: i.title, culprit: i.culprit, status: i.status, count: i.count, usersAffected: i.usersAffected, lastSeen: i.lastSeen, level: i.level };
}

/**
 * Trace ids worth looking up for an event:
 *   - the event's own trace (a fetch/XHR that failed, or a backend error)
 *   - traces of network calls in its breadcrumbs (the API calls just before a JS error)
 */
function traceIdsOf(event) {
  const ids = new Set();
  if (event.traceId) ids.add(event.traceId);
  for (const c of event.breadcrumbs || []) {
    const t = c && c.data && (c.data.traceId || c.data.trace_id);
    if (typeof t === 'string' && /^[0-9a-f]{32}$/.test(t)) ids.add(t);
  }
  return [...ids];
}

/**
 * GET /api/projects/:projectId/issues/:issueId/related-logs
 * Backend logs (from the log explorer) that share a trace id with the
 * issue's most recent events. This is the "frontend error → backend cause" link.
 */
async function relatedLogs(req, res, next) {
  try {
    const store = getStore();
    const events = await store.listEvents(req.project._id, req.params.issueId, { limit: 10 });
    const traceIds = [...new Set(events.flatMap(traceIdsOf))].slice(0, 50);
    const logs = await store.findLogsByTraceIds(req.project._id, traceIds, { limit: 200 });
    res.json({ success: true, data: { traceIds, logs } });
  } catch (err) {
    next(err);
  }
}

/**
 * GET  /:issueId/analysis          cached AI analysis (or null) + whether AI is configured
 * POST /:issueId/analyze?refresh=1 run (or re-run) the analysis
 */
async function getAnalysis(req, res, next) {
  try {
    const store = getStore();
    const issue = await store.getIssue(req.project._id, req.params.issueId);
    if (!issue) return res.status(404).json({ success: false, error: 'Issue not found' });
    const analysis = await store.getAiAnalysis(req.project._id, issue.fingerprint);
    res.json({ success: true, data: { analysis, configured: ai.isConfigured() } });
  } catch (err) {
    next(err);
  }
}

async function analyze(req, res, next) {
  try {
    const issue = await getStore().getIssue(req.project._id, req.params.issueId);
    if (!issue) return res.status(404).json({ success: false, error: 'Issue not found' });
    const analysis = await ai.analyzeIssue({ project: req.project, issue, refresh: req.query.refresh === '1' || req.query.refresh === 'true' });
    res.json({ success: true, data: { analysis } });
  } catch (err) {
    if (err instanceof ai.AiError) return res.status(err.status).json({ success: false, error: err.message });
    next(err);
  }
}

module.exports = { listIssues, getIssue, listIssueEvents, updateIssue, relatedLogs, getAnalysis, analyze, traceIdsOf, slim };
