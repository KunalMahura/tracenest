'use strict';

/**
 * Source map upload, authenticated with the project's SECRET API key, so it
 * can run in CI without a user login:
 *
 *   POST /api/sourcemaps   X-API-Key: tn_…
 *   { "release": "1.4.0", "file": "assets/index-3f9a.js", "map": { ...source map JSON... } }
 *
 *   GET  /api/sourcemaps?release=1.4.0     X-API-Key: tn_…     (list uploaded maps)
 *
 * See scripts/upload-sourcemaps.js for a ready-made CLI.
 */

const express = require('express');
const { body, query } = require('express-validator');
const apiKeyMiddleware = require('../middleware/apiKey.middleware');
const validate = require('../middleware/validate.middleware');
const { saveSourceMap } = require('../services/sourcemap.service');
const { getStore } = require('../storage');

const router = express.Router();

router.use(apiKeyMiddleware);

router.post(
  '/',
  express.json({ limit: '30mb' }), // a 20 MB map grows when JSON-escaped as a string
  [
    body('release').isString().trim().isLength({ min: 1, max: 200 }),
    body('file').isString().trim().isLength({ min: 1, max: 500 }),
    body('map').exists().withMessage('map is required'),
  ],
  validate,
  async (req, res, next) => {
    try {
      const doc = await saveSourceMap({ projectId: req.project._id, release: req.body.release, file: req.body.file, map: req.body.map });
      res.status(201).json({ success: true, data: { sourceMap: doc } });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/', [query('release').isString().isLength({ min: 1, max: 200 })], validate, async (req, res, next) => {
  try {
    const maps = await getStore().listSourceMaps(req.project._id, req.query.release);
    res.json({ success: true, data: { sourceMaps: maps } });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
