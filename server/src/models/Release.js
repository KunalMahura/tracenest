'use strict';

const mongoose = require('mongoose');

/**
 * Release: one version of the customer's app (the SDK's `release` option),
 * created the first time an event or session mentions it. "Latest release"
 * = most recently first-seen, used for priority scores and comparisons.
 */
const releaseSchema = new mongoose.Schema(
  {
    projectId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    version:      { type: String, required: true, maxlength: 200 },
    firstSeen:    { type: Date, required: true },
    lastSeen:     { type: Date, required: true },
    environments: { type: [String], default: [] },
    users:        { type: Number, default: 0 }, // approximate distinct users (Redis HyperLogLog snapshot)
  },
  { versionKey: false }
);

releaseSchema.index({ projectId: 1, version: 1 }, { unique: true });
releaseSchema.index({ projectId: 1, firstSeen: -1 });

module.exports = mongoose.model('Release', releaseSchema);
