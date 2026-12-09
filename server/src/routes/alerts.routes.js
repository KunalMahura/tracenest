'use strict';

const express   = require('express');
const { body }  = require('express-validator');
const router    = express.Router();
const authMiddleware = require('../middleware/auth.middleware');
const validate  = require('../middleware/validate.middleware');
const ctrl = require('../controllers/alerts.controller');
const AlertRule = require('../models/AlertRule');
const { checkUrlSyntax } = require('../utils/safeFetch');

router.use(authMiddleware);

/**
 * Webhook URLs are checked when saved (fast, clear error) AND again with a
 * DNS lookup every time something is sent (see utils/safeFetch.js).
 */
const safeUrl = (field) => body(field).optional({ values: 'falsy' }).isString().custom((v) => {
  const err = checkUrlSyntax(v, { allowPrivate: process.env.ALLOW_PRIVATE_WEBHOOKS === 'true' });
  if (err) throw new Error(err);
  return true;
});

const ruleFields = (isCreate) => [
  isCreate ? body('name').isString().trim().notEmpty().isLength({ max: 100 }) : body('name').optional().isString().trim().notEmpty().isLength({ max: 100 }),
  (isCreate ? body('conditionType') : body('conditionType').optional())
    .isIn([...AlertRule.METRIC_TYPES, ...AlertRule.ISSUE_TYPES]).withMessage('Unknown conditionType'),
  body('threshold').optional({ values: 'null' }).isFloat({ min: 0 }),
  body('windowMinutes').optional().isInt({ min: 1, max: 1440 }),
  body('cooldownMinutes').optional().isInt({ min: 0, max: 10080 }),
  body('enabled').optional().isBoolean(),
  body('emailEnabled').optional().isBoolean(),
  body('emailTo').optional().isArray({ max: 10 }),
  body('emailTo.*').isEmail().withMessage('emailTo must contain valid email addresses'),
  body('environment').optional().isString().isLength({ max: 100 }),
  safeUrl('webhookUrl'),
  safeUrl('slackWebhookUrl'),
];

// ── Alert Rules ────────────────────────────────────────────────────
// POST   /api/alerts/rules          — create a new alert rule
router.post('/rules',         ruleFields(true), validate, ctrl.createRule);

// GET    /api/alerts/rules?projectId — list rules for a project
router.get('/rules',          ctrl.listRules);

// PATCH  /api/alerts/rules/:id      — update rule fields
router.patch('/rules/:id',    ruleFields(false), validate, ctrl.updateRule);

// DELETE /api/alerts/rules/:id      — delete a rule
router.delete('/rules/:id',   ctrl.deleteRule);

// POST   /api/alerts/rules/:id/test — send a test notification on every channel
router.post('/rules/:id/test', ctrl.testRule);

// ── Delivery log ───────────────────────────────────────────────────
// GET    /api/alerts/deliveries?projectId — email/Slack/webhook delivery attempts
router.get('/deliveries',     ctrl.listDeliveries);

// ── Triggered Alerts ───────────────────────────────────────────────
// GET    /api/alerts?projectId       — list triggered alerts
router.get('/',               ctrl.listAlerts);

// PATCH  /api/alerts/:id/resolve    — mark alert as resolved
router.patch('/:id/resolve',  ctrl.resolveAlert);

module.exports = router;
