'use strict';

const mongoose = require('mongoose');

/**
 * Issue: one bug, i.e. all events that share a fingerprint.
 *
 * Counters are updated with $inc on every event (atomic, no read-modify-write
 * race between worker replicas). "usersAffected" is an approximate distinct
 * count kept in a Redis HyperLogLog (see storage/mongoStore.js), because
 * storing every user hash on the issue would grow without limit.
 */
const issueSchema = new mongoose.Schema(
  {
    projectId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    fingerprint: { type: String, required: true },

    title:    { type: String, required: true, maxlength: 300 },
    culprit:  { type: String, default: '' },   // top in-app frame, e.g. "checkout (src/cart.js)"
    type:     { type: String, default: 'Error' },
    level:    { type: String, default: 'error' },
    platform: { type: String, default: '' },

    status: { type: String, enum: ['open', 'resolved', 'ignored'], default: 'open' },
    resolvedAt:     { type: Date },
    regressedAt:    { type: Date },   // last time a resolved issue came back

    count:          { type: Number, default: 0 },
    usersAffected:  { type: Number, default: 0 },
    firstSeen:      { type: Date, required: true },
    lastSeen:       { type: Date, required: true },
    firstRelease:   { type: String },
    lastRelease:    { type: String },
    releases:       { type: [String], default: [] },     // every release this issue was seen in
    environments:   { type: [String], default: [] },
    lastEventId:    { type: String },

    priority:       { type: Number, default: 0 },        // Phase 5 score, recomputed by the worker
    lastAlertAt:    { type: Date },                      // Phase 3 cooldown
  },
  { timestamps: true, versionKey: false }
);

// One issue per fingerprint per project (also makes concurrent upserts safe).
issueSchema.index({ projectId: 1, fingerprint: 1 }, { unique: true });
// Issue list: filter by status, sort by recency / volume / priority.
issueSchema.index({ projectId: 1, status: 1, lastSeen: -1 });
issueSchema.index({ projectId: 1, status: 1, count: -1 });
issueSchema.index({ projectId: 1, status: 1, priority: -1 });

module.exports = mongoose.model('Issue', issueSchema);
