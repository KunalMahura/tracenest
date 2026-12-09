'use strict';

const { Router } = require('express');
const authMiddleware = require('../middleware/auth.middleware');
const ownedProject = require('../middleware/ownedProject.middleware');
const ctrl = require('../controllers/releases.controller');

const router = Router({ mergeParams: true });
router.use(authMiddleware, ownedProject);

router.get('/', ctrl.listReleases);
router.get('/compare', ctrl.compareReleases); // before /:release so "compare" isn't read as a version
router.get('/:release/issues', ctrl.releaseIssues);

module.exports = router;
