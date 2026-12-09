'use strict';

const mongoose = require('mongoose');

/**
 * AiAnalysis: cached root-cause analysis for one issue fingerprint.
 * Cached because every call costs money and takes seconds; the same bug
 * gives the same answer. "Re-analyze" in the dashboard refreshes it.
 * Kept 30 days.
 */
const aiAnalysisSchema = new mongoose.Schema(
  {
    projectId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    fingerprint: { type: String, required: true },
    issueId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Issue' },
    model:       { type: String },
    result:      { type: mongoose.Schema.Types.Mixed, required: true }, // { summary, likely_cause, suggested_fix, confidence, ... }
    suspectCommits: { type: mongoose.Schema.Types.Mixed, default: [] },
    usage:       { type: mongoose.Schema.Types.Mixed },                 // token counts, for cost visibility
    expiresAt:   { type: Date, default: () => new Date(Date.now() + 30 * 24 * 3600 * 1000) },
  },
  { timestamps: true, versionKey: false }
);

aiAnalysisSchema.index({ projectId: 1, fingerprint: 1 }, { unique: true });
aiAnalysisSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('AiAnalysis', aiAnalysisSchema);
