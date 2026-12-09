'use strict';

const mongoose = require('mongoose');
const env = require('../config/env');

/**
 * Event: one occurrence of an error (one captureException / onerror call).
 *
 * Retention: events expire after EVENT_TTL_DAYS via a TTL index. Issues are
 * kept (they are small and hold the counters), so history survives even
 * after the raw events are gone.
 */
const frameSchema = new mongoose.Schema(
  {
    function: String,
    file:     String,
    line:     Number,
    column:   Number,
    inApp:    Boolean,
    // Filled when a source map for this release resolved the minified position.
    original: {
      source: String, line: Number, column: Number, name: String,
      firstLine: Number,   // line number of lines[0]
      lines: [String],     // a few lines of original code around the error
    },
  },
  { _id: false }
);

const eventSchema = new mongoose.Schema(
  {
    projectId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    issueId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Issue', required: true },
    eventId:     { type: String, required: true },   // UUID from the SDK
    fingerprint: { type: String, required: true },

    timestamp:   { type: Date, required: true },
    receivedAt:  { type: Date, default: Date.now },
    level:       String,
    platform:    String,
    message:     { type: String, maxlength: 5000 },
    type:        String,
    stack:       { type: String, maxlength: 20000 },
    frames:      [frameSchema],
    mechanism:   String,
    url:         String,
    release:     String,
    environment: String,
    userHash:    String,
    traceId:     String,  // Phase 4: W3C trace id, links to backend logs
    context:     mongoose.Schema.Types.Mixed,
    tags:        mongoose.Schema.Types.Mixed,
    extra:       mongoose.Schema.Types.Mixed,
    breadcrumbs: mongoose.Schema.Types.Mixed,
    sdk:         mongoose.Schema.Types.Mixed,

    expiresAt:   { type: Date, required: true },
  },
  { versionKey: false }
);

eventSchema.index({ projectId: 1, eventId: 1 }, { unique: true }); // final dedupe guard
eventSchema.index({ issueId: 1, timestamp: -1 });                  // issue detail page
eventSchema.index({ projectId: 1, traceId: 1 }, { sparse: true }); // Phase 4 correlation
eventSchema.index({ projectId: 1, release: 1, timestamp: -1 });    // Phase 5 release health
eventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });    // retention (TTL)

eventSchema.statics.makeExpiresAt = function () {
  return new Date(Date.now() + env.EVENT_TTL_DAYS * 24 * 60 * 60 * 1000);
};

module.exports = mongoose.model('Event', eventSchema);
