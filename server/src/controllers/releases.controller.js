'use strict';

/**
 * Releases API (JWT + project owner; mounted at /api/projects/:projectId/releases)
 *
 *   GET /                         releases newest-first, with crash-free %, error
 *                                 rates, users, new/regressed issues and regression flags
 *   GET /compare?a=1.0.0&b=1.1.0  side-by-side numbers + deltas + issues new in b
 *   GET /:release/issues          issues first seen in / regressed in one release
 */

const { getStore } = require('../storage');
const { summarize, flagRegressions, compare } = require('../services/releaseHealth');

async function loadReleases(projectId, environment) {
  const rows = await getStore().listReleaseStats(projectId, { environment, limit: 50 });
  return flagRegressions(rows.map(summarize));
}

async function listReleases(req, res, next) {
  try {
    const releases = await loadReleases(req.project._id, req.query.environment);
    res.json({ success: true, data: { releases } });
  } catch (err) {
    next(err);
  }
}

async function compareReleases(req, res, next) {
  try {
    const { a, b } = req.query;
    if (!a || !b) return res.status(400).json({ success: false, error: 'Query params a and b (release versions) are required' });
    const releases = await loadReleases(req.project._id, req.query.environment);
    const ra = releases.find((r) => r.release === a);
    const rb = releases.find((r) => r.release === b);
    if (!ra || !rb) return res.status(404).json({ success: false, error: 'Release not found' });
    const issuesB = await getStore().listReleaseIssues(req.project._id, b);
    res.json({ success: true, data: { ...compare(ra, rb), newInB: issuesB.newIssues, regressedInB: issuesB.regressed } });
  } catch (err) {
    next(err);
  }
}

async function releaseIssues(req, res, next) {
  try {
    const data = await getStore().listReleaseIssues(req.project._id, req.params.release);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

module.exports = { listReleases, compareReleases, releaseIssues };
