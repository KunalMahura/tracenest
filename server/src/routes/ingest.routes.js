'use strict';

const { Router } = require('express');

const {
  ingestSingle,
  ingestBatchHandler,
  ingestStream,
} = require('../controllers/ingest.controller');

const express = require('express');
const env = require('../config/env');
const apiKeyMiddleware = require('../middleware/apiKey.middleware');
const publicKeyMiddleware = require('../middleware/publicKey.middleware');
const validate = require('../middleware/validate.middleware');
const { ingestLimiter } = require('../middleware/rateLimit.middleware');
const { parseEventsBody, validateEvents, ingestEvents } = require('../controllers/events.controller');

const router = Router();

// POST /api/ingest/events?project=<id>&key=<publicKey> — error events from the SDK (DSN auth).
// Registered BEFORE the X-API-Key middleware below, which is for the log endpoints only.
// Body is read as text whatever the Content-Type (the browser SDK sends text/plain
// to avoid a CORS preflight); the size limit returns 413 before any parsing.
router.post(
  '/events',
  publicKeyMiddleware,
  ingestLimiter,
  express.text({ type: () => true, limit: `${env.MAX_EVENT_PAYLOAD_KB}kb` }),
  parseEventsBody,
  validateEvents,
  validate,
  ingestEvents
);

// All log ingest routes below are authenticated via the secret X-API-Key header
router.use(apiKeyMiddleware);
router.use(ingestLimiter);

// POST /api/ingest        — single log entry (JSON body)
router.post('/', ingestSingle);

// POST /api/ingest/batch  — array of log entries (JSON array body)
router.post('/batch', ingestBatchHandler);

// POST /api/ingest/stream — NDJSON stream body
// Note: bodyParser is bypassed for this route in app.js
// so that we can pipe req directly to the stream parser
router.post('/stream', (req, _res, next) => {
  // Give large uploads extra time
  req.setTimeout(60_000);
  next();
}, ingestStream);

module.exports = router;
