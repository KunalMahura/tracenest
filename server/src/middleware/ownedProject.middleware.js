'use strict';

const { getStore } = require('../storage');

/**
 * Loads the project from :projectId and checks the signed-in user owns it.
 * This is TraceNest's authorization model: every project belongs to exactly
 * one user, and only that user can read or change its data. Returns 404 (not
 * 403) for other users' projects so project ids can't be probed.
 *
 * Must run after authMiddleware (needs req.user).
 */
async function ownedProject(req, res, next) {
  try {
    const project = await getStore().getOwnedProject(req.params.projectId, req.user.userId);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
    req.project = project;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = ownedProject;
