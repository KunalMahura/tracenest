'use strict';

const mongoose = require('mongoose');

/**
 * AlertDelivery: one attempt-series to send one alert to one channel
 * (email / slack / webhook). Shown in the dashboard so the owner can see
 * WHY a notification did or didn't arrive. Kept for 30 days.
 */
const deliverySchema = new mongoose.Schema(
  {
    projectId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    alertId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Alert' },
    ruleId:     { type: mongoose.Schema.Types.ObjectId, ref: 'AlertRule' },
    channel:    { type: String, enum: ['email', 'slack', 'webhook'], required: true },
    target:     { type: String },  // masked, e.g. "https://hooks.slack.com/…/XXXX"
    status:     { type: String, enum: ['success', 'failed', 'skipped'], required: true },
    attempts:   { type: Number, default: 0 },
    statusCode: { type: Number },
    error:      { type: String },
    durationMs: { type: Number },
    expiresAt:  { type: Date, default: () => new Date(Date.now() + 30 * 24 * 3600 * 1000) },
  },
  { timestamps: true, versionKey: false }
);

deliverySchema.index({ projectId: 1, createdAt: -1 });
deliverySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('AlertDelivery', deliverySchema);
