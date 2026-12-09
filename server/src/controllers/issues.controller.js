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

module.exports = { listIssues, getIssue, listIssueEvents, updateIssue, slim };
