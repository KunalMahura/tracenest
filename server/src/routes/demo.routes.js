'use strict';

/**
 * Bug Lab demo backend (see controllers/demo.controller.js).
 * Not under /api/ingest on purpose: the SDK never reports its own calls to
 * /api/ingest/*, and these calls MUST be captured to show the flow.
 */
const { Router } = require('express');
const publicKeyMiddleware = require('../middleware/publicKey.middleware');
const { ingestLimiter } = require('../middleware/rateLimit.middleware');
const { demoCheckout, demoSlow } = require('../controllers/demo.controller');

const router = Router();
router.post('/checkout', publicKeyMiddleware, ingestLimiter, demoCheckout);
router.get('/slow', demoSlow);

module.exports = router;
