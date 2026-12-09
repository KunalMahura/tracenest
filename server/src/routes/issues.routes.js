'use strict';

const { Router } = require('express');
const { body, param } = require('express-validator');
const authMiddleware = require('../middleware/auth.middleware');
const ownedProject   = require('../middleware/ownedProject.middleware');
const validate       = require('../middleware/validate.middleware');
const ctrl           = require('../controllers/issues.controller');

// mergeParams: read :projectId from the mount path /api/projects/:projectId/issues
const router = Router({ mergeParams: true });

router.use(authMiddleware, ownedProject);

router.get('/', ctrl.listIssues);
router.get('/:issueId', ctrl.getIssue);
router.get('/:issueId/events', ctrl.listIssueEvents);
router.get('/:issueId/related-logs', ctrl.relatedLogs); // Phase 4: logs with the same trace id
router.get('/:issueId/analysis', ctrl.getAnalysis);      // Phase 6: cached AI root-cause analysis
router.post('/:issueId/analyze', ctrl.analyze);          // Phase 6: run / refresh it (rate-limited)
router.patch(
  '/:issueId',
  [
    param('issueId').isString(),
    body('status').isIn(['open', 'resolved', 'ignored']).withMessage('status must be open, resolved or ignored'),
  ],
  validate,
  ctrl.updateIssue
);

module.exports = router;
