'use strict';

const mongoose = require('mongoose');

/**
 * ReleaseHealth: pre-aggregated counters per (project, release, environment, hour).
 *
 * Each session or error event does one atomic $inc on its hour's document,
 * so the releases page reads a few hundred small docs instead of scanning
 * millions of sessions/events.
 *
 *   crash-free sessions % = 1 − crashed / started
 *
 * Kept 90 days (TTL).
 */
const releaseHealthSchema = new mongoose.Schema(
  {
    projectId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    release:     { type: String, required: true },
    environment: { type: String, default: '' },
    hour:        { type: Date, required: true }, // bucket start (UTC, minutes/seconds = 0)

    started:     { type: Number, default: 0 },  // sessions
    errored:     { type: Number, default: 0 },  // sessions with ≥1 handled error
    crashed:     { type: Number, default: 0 },  // sessions with an unhandled error
    errorEvents: { type: Number, default: 0 },  // error events in this release
    newIssues:   { type: Number, default: 0 },  // issues FIRST seen in this release

    expiresAt:   { type: Date, required: true },
  },
  { versionKey: false }
);

releaseHealthSchema.index({ projectId: 1, release: 1, environment: 1, hour: 1 }, { unique: true });
releaseHealthSchema.index({ projectId: 1, hour: -1 });
releaseHealthSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('ReleaseHealth', releaseHealthSchema);
