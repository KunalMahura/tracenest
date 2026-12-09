'use strict';

const Project = require('../models/Project');
const env     = require('../config/env');
const { getUsage } = require('../services/quota.service');
const publicKeyMiddleware = require('../middleware/publicKey.middleware');
const AlertRule = require('../models/AlertRule');

/**
 * Every new project gets two issue alerts by default, emailed to the owner:
 * "new issue" and "regression". Owners can edit or disable them on the Alerts page.
 */
function createDefaultAlertRules(projectId) {
  return AlertRule.insertMany([
    { projectId, name: 'New issue', conditionType: 'new_issue', cooldownMinutes: 0 },
    { projectId, name: 'Resolved issue came back', conditionType: 'regression', cooldownMinutes: 60 },
  ]);
}

/**
 * Builds the DSN shown in the dashboard: https://<publicKey>@<api host>/<projectId>
 * Uses PUBLIC_API_URL when set (the API may sit behind a proxy/CDN), otherwise
 * the host this request came in on.
 */
function buildDsn(req, project) {
  const base = env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`;
  const u = new URL(base);
  return `${u.protocol}//${project.publicKey}@${u.host}${u.pathname.replace(/\/$/, '')}/${project._id}`;
}

/** Projects created before 1.2 have no public key yet: create one on first use. */
async function ensurePublicKey(project) {
  if (!project.publicKey) {
    project.publicKey = Project.generatePublicKey();
    await project.save();
  }
  return project;
}

/**
 * POST /api/projects
 * Creates a new project and generates its API key.
 * The raw API key is returned ONCE — it is never stored in the DB.
 */
async function createProject(req, res, next) {
  try {
    const { name, description } = req.body;

    // Public sign-up: cap projects per account to protect shared storage
    const existing = await Project.countDocuments({ userId: req.user.userId });
    if (existing >= env.MAX_PROJECTS_PER_USER) {
      return res.status(403).json({
        success: false,
        error: `Project limit reached (${env.MAX_PROJECTS_PER_USER} per account). Delete a project to create another.`,
      });
    }

    const { rawKey, hash, prefix } = Project.generateApiKey();

    const project = await Project.create({
      userId:       req.user.userId,
      name,
      description,
      apiKeyHash:   hash,
      apiKeyPrefix: prefix,
    });

    await createDefaultAlertRules(project._id);

    return res.status(201).json({
      success: true,
      data: {
        project,
        apiKey: rawKey, // ← Shown once only!
        dsn:    buildDsn(req, project), // public; can be shown again any time
        warning: 'Store your API key now — it cannot be retrieved again',
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/projects
 * Lists all projects owned by the authenticated user.
 */
async function listProjects(req, res, next) {
  try {
    const projects = await Project
      .find({ userId: req.user.userId })
      .sort({ createdAt: -1 });

    res.json({ success: true, data: { projects, count: projects.length } });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/projects/:id
 * Returns a single project (must be owned by the requesting user).
 */
async function getProject(req, res, next) {
  try {
    const project = await Project.findOne({
      _id:    req.params.id,
      userId: req.user.userId,
    });

    if (!project) {
      return res.status(404).json({ success: false, error: 'Project not found' });
    }

    res.json({ success: true, data: { project } });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /api/projects/:id
 * Deletes a project (must be owned by the requesting user).
 */
async function deleteProject(req, res, next) {
  try {
    const project = await Project.findOneAndDelete({
      _id:    req.params.id,
      userId: req.user.userId,
    });

    if (!project) {
      return res.status(404).json({ success: false, error: 'Project not found' });
    }

    res.json({ success: true, data: { message: 'Project deleted successfully' } });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/projects/:id/regenerate-key
 * Generates a new API key for a project.
 * The old key is immediately invalidated.
 */
async function regenerateApiKey(req, res, next) {
  try {
    const project = await Project.findOne({
      _id:    req.params.id,
      userId: req.user.userId,
    });

    if (!project) {
      return res.status(404).json({ success: false, error: 'Project not found' });
    }

    const { rawKey, hash, prefix } = Project.generateApiKey();
    project.apiKeyHash   = hash;
    project.apiKeyPrefix = prefix;
    await project.save();

    res.json({
      success: true,
      data: {
        apiKey: rawKey,
        warning: 'Your old API key is now invalid. Store this new key immediately.',
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/projects/:id/usage
 * Returns today's log quota usage: { limit, used, remaining, resetsAt }.
 */
async function getProjectUsage(req, res, next) {
  try {
    const project = await Project.findOne({
      _id:    req.params.id,
      userId: req.user.userId,
    });

    if (!project) {
      return res.status(404).json({ success: false, error: 'Project not found' });
    }

    const usage = await getUsage(project);
    res.json({ success: true, data: { usage } });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/projects/:id/dsn
 * Returns the DSN for error monitoring plus the allowed-origins list.
 */
async function getDsn(req, res, next) {
  try {
    const project = await Project.findOne({ _id: req.params.id, userId: req.user.userId });
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
    await ensurePublicKey(project);
    res.json({
      success: true,
      data: { dsn: buildDsn(req, project), publicKey: project.publicKey, allowedOrigins: project.allowedOrigins, githubRepo: project.githubRepo || '' },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/projects/:id/settings
 * Body: { allowedOrigins?: string[], dailyEventQuota?: number }
 */
async function updateSettings(req, res, next) {
  try {
    const project = await Project.findOne({ _id: req.params.id, userId: req.user.userId });
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });

    if (Array.isArray(req.body.allowedOrigins)) {
      project.allowedOrigins = [...new Set(req.body.allowedOrigins.map((o) => String(o).trim().replace(/\/$/, '')).filter(Boolean))];
    }
    if (req.body.dailyEventQuota !== undefined) project.dailyEventQuota = req.body.dailyEventQuota;
    if (req.body.githubRepo !== undefined) project.githubRepo = String(req.body.githubRepo).trim();
    await ensurePublicKey(project);
    await project.save();
    publicKeyMiddleware.clearCache(); // apply now on this instance (others within 30 s)
    res.json({ success: true, data: { project, dsn: buildDsn(req, project) } });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/projects/:id/rotate-public-key
 * Issues a new DSN. Apps still using the old DSN stop being accepted
 * (within 30 s on other API instances, because of the lookup cache).
 */
async function rotatePublicKey(req, res, next) {
  try {
    const project = await Project.findOne({ _id: req.params.id, userId: req.user.userId });
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
    project.publicKey = Project.generatePublicKey();
    await project.save();
    publicKeyMiddleware.clearCache();
    res.json({ success: true, data: { dsn: buildDsn(req, project), publicKey: project.publicKey } });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createDefaultAlertRules,
  getDsn,
  updateSettings,
  rotatePublicKey,
  buildDsn,
  createProject,
  listProjects,
  getProject,
  deleteProject,
  regenerateApiKey,
  getProjectUsage,
};
