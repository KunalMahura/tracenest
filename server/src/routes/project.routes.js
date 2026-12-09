'use strict';

const { Router } = require('express');
const { body } = require('express-validator');

const {
  createProject,
  listProjects,
  getProject,
  deleteProject,
  regenerateApiKey,
  getProjectUsage,
  getDsn,
  updateSettings,
  rotatePublicKey,
} = require('../controllers/project.controller');

const authMiddleware = require('../middleware/auth.middleware');
const validate       = require('../middleware/validate.middleware');

const router = Router();

// All project routes require a valid JWT
router.use(authMiddleware);

// POST /api/projects
router.post(
  '/',
  [
    body('name')
      .notEmpty().withMessage('Project name is required')
      .trim()
      .isLength({ max: 100 }).withMessage('Project name too long'),
    body('description')
      .optional()
      .trim()
      .isLength({ max: 500 }).withMessage('Description too long'),
  ],
  validate,
  createProject
);

// GET /api/projects
router.get('/', listProjects);

// GET /api/projects/:id
router.get('/:id', getProject);

// GET /api/projects/:id/usage — today's log quota usage
router.get('/:id/usage', getProjectUsage);

// DELETE /api/projects/:id
router.delete('/:id', deleteProject);

// POST /api/projects/:id/regenerate-key
router.post('/:id/regenerate-key', regenerateApiKey);

// ── Error monitoring (DSN) ─────────────────────────────────────────
router.get('/:id/dsn', getDsn);
router.post('/:id/rotate-public-key', rotatePublicKey);
router.patch(
  '/:id/settings',
  [
    body('allowedOrigins').optional().isArray({ max: 50 }).withMessage('allowedOrigins must be an array (max 50)'),
    body('allowedOrigins.*')
      .isString()
      .matches(/^(\*|(https?:\/\/)?(\*\.)?[a-z0-9.-]+(:\d+)?)$/i)
      .withMessage('Each origin must look like https://shop.example.com, *.example.com or *'),
    body('dailyEventQuota').optional().isInt({ min: 0, max: 10000000 }).toInt(),
    body('githubRepo').optional().isString().matches(/^$|^[\w.-]+\/[\w.-]+$/).withMessage('githubRepo must look like owner/repo'),
  ],
  validate,
  updateSettings
);

module.exports = router;
