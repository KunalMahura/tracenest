'use strict';

const mongoose = require('mongoose');
const env = require('../config/env');

/**
 * SourceMap: a .map file uploaded for one release, used to turn minified
 * stack positions (index-3f9a.js:1:48213) back into original ones
 * (src/cart/checkout.ts:42:7).
 *
 * Stored gzip-compressed in the document itself. Source maps compress ~5-10x,
 * so the 20 MB upload limit stays well under MongoDB's 16 MB document limit
 * without needing GridFS (simpler to explain and to back up).
 */
const sourceMapSchema = new mongoose.Schema(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    release:   { type: String, required: true },
    // Path of the minified file the map belongs to, e.g. "assets/index-3f9a.js"
    // (no origin, no leading slash, no ".map").
    file:      { type: String, required: true },
    gz:        { type: Buffer, required: true },
    size:      { type: Number, required: true }, // uncompressed bytes
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false }
);

sourceMapSchema.index({ projectId: 1, release: 1, file: 1 }, { unique: true });
sourceMapSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

sourceMapSchema.statics.makeExpiresAt = function () {
  return new Date(Date.now() + env.SOURCEMAP_TTL_DAYS * 24 * 60 * 60 * 1000);
};

module.exports = mongoose.model('SourceMap', sourceMapSchema);
