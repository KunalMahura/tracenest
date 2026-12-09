'use strict';

const mongoose = require('mongoose');
const crypto = require('crypto');

// Metric rules (Phase 1, evaluated over logs) need a threshold.
const METRIC_TYPES = ['error_rate', 'p95_latency', 'p99_latency', 'request_count'];
// Issue rules (Phase 3, evaluated over grouped error events).
const ISSUE_TYPES = ['new_issue', 'issue_spike', 'regression', 'new_release_errors'];

/**
 * AlertRule — defines a condition that should trigger an alert.
 *
 * Example rules:
 *   - "Error rate > 10% in the last 5 minutes"
 *   - "P95 latency > 2000ms in the last 10 minutes"
 */
const alertRuleSchema = new mongoose.Schema(
  {
    projectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
      index: true,
    },
    name: { type: String, required: true, trim: true },

    // What metric to evaluate
    //   new_issue          — first time a fingerprint is seen
    //   issue_spike        — one issue gets >= threshold events in windowMinutes
    //   regression         — a resolved issue happens again
    //   new_release_errors — a new release gets >= threshold error events
    //                        within windowMinutes of its first event
    conditionType: {
      type: String,
      enum: [...METRIC_TYPES, ...ISSUE_TYPES],
      required: true,
    },

    // The value that, when exceeded, triggers the alert
    // For error_rate: percentage (0-100)
    // For latency types: milliseconds
    // For request_count: count per window
    // (new_issue / regression don't use it; spikes and new_release_errors do)
    threshold: {
      type: Number,
      required() { return METRIC_TYPES.includes(this.conditionType) || this.conditionType === 'issue_spike'; },
    },

    // Rolling time window in minutes to evaluate the condition over
    windowMinutes: { type: Number, default: 5, min: 1, max: 1440 },

    // Optional generic webhook URL; payloads are signed with webhookSecret (HMAC-SHA256)
    webhookUrl: { type: String },
    webhookSecret: { type: String, default: () => crypto.randomBytes(24).toString('hex') },

    // ── Channels (Phase 3) ────────────────────────────────────────
    // Email goes to the PROJECT OWNER by default, plus any extra addresses.
    emailEnabled:    { type: Boolean, default: true },
    emailTo:         { type: [String], default: [] },
    slackWebhookUrl: { type: String },

    // Don't re-send the same alert (same rule + same issue/release) within this time.
    cooldownMinutes: { type: Number, default: 30, min: 0, max: 10080 },
    // Only match events from this environment (e.g. "production"); empty = all.
    environment:     { type: String, default: '' },

    enabled: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// The secret is only shown to the owner via the rules API, never in alert payloads.
alertRuleSchema.statics.METRIC_TYPES = METRIC_TYPES;
alertRuleSchema.statics.ISSUE_TYPES = ISSUE_TYPES;

module.exports = mongoose.model('AlertRule', alertRuleSchema);
