'use strict';

const mongoose = require('mongoose');
const crypto = require('crypto');
const env = require('../config/env');

/** pk_ + 32 hex chars. Public (see publicKey below). */
function generatePublicKey() {
  return `pk_${crypto.randomBytes(16).toString('hex')}`;
}

const projectSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    name:        { type: String, required: true, trim: true },
    description: { type: String, trim: true, default: '' },

    // SHA-256 hash of the raw API key — what's stored in the DB
    // The raw key is never persisted; shown to the user once on creation
    apiKeyHash: { type: String, required: true, unique: true },

    // First 11 chars of raw key (e.g. "tn_a1b2c3d4") for display/identification
    apiKeyPrefix: { type: String, required: true },

    isActive: { type: Boolean, default: true },

    // ── Error monitoring (DSN) ─────────────────────────────────────
    // PUBLIC key used in the DSN (https://<publicKey>@host/<projectId>).
    // Unlike apiKey it ships in browser bundles, so it can only submit events,
    // and only from allowedOrigins. Stored in plain text on purpose: it is
    // not a secret, and the dashboard must be able to show the DSN again.
    publicKey: {
      type: String,
      unique: true,
      sparse: true, // old projects get one from scripts/migrate-phase2.js or lazily
      default: () => generatePublicKey(),
    },
    // Origins allowed to send browser events, e.g. ["https://shop.example.com"].
    // Empty = any origin (like a fresh Sentry project); the dashboard warns about it.
    // "*.example.com" matches any subdomain.
    allowedOrigins: { type: [String], default: [] },

    // Optional "owner/repo" on GitHub: lets the AI assistant list recent
    // commits that touched files in an issue's stack trace (Phase 6).
    githubRepo: { type: String, trim: true, default: '' },

    // Max logs this project may ingest per UTC day. Today's count lives in
    // Redis (see services/quota.service.js) and resets automatically at midnight.
    dailyLogQuota: {
      type: Number,
      min: 0,
      default: () => env.DEFAULT_DAILY_LOG_QUOTA,
    },
    // Max error events per UTC day (separate counter from logs).
    dailyEventQuota: {
      type: Number,
      min: 0,
      default: () => env.DEFAULT_DAILY_EVENT_QUOTA,
    },
  },
  { timestamps: true }
);

// ── Serialization ──────────────────────────────────────────────────
projectSchema.set('toJSON', {
  transform(_doc, ret) {
    delete ret.apiKeyHash; // Never expose the hash
    delete ret.__v;
    return ret;
  },
});

// ── Static: generate a new API key ────────────────────────────────
/**
 * Creates a cryptographically random API key.
 * @returns {{ rawKey: string, hash: string, prefix: string }}
 *   rawKey  — full key shown to user once (e.g. "tn_a1b2c3d4e5...")
 *   hash    — SHA-256 hash stored in DB
 *   prefix  — first 11 chars for display (e.g. "tn_a1b2c3d4")
 */
projectSchema.statics.generateApiKey = function () {
  const raw    = crypto.randomBytes(24).toString('hex'); // 48 hex chars
  const rawKey = `tn_${raw}`;
  const hash   = crypto.createHash('sha256').update(rawKey).digest('hex');
  const prefix = rawKey.slice(0, 11); // "tn_" + 8 chars
  return { rawKey, hash, prefix };
};

// ── Static: look up project by raw API key ────────────────────────
/**
 * Hashes the provided raw key and queries for a matching active project.
 * This is the main auth check on ingest routes.
 */
projectSchema.statics.findByApiKey = function (rawKey) {
  const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
  return this.findOne({ apiKeyHash: hash, isActive: true });
};

projectSchema.statics.generatePublicKey = generatePublicKey;

/**
 * Is a browser Origin allowed to send events for this project?
 * Requests without an Origin header (servers, curl, Node SDK) are allowed;
 * the origin check only protects against other websites reusing a public DSN.
 */
projectSchema.statics.isOriginAllowed = function (allowedOrigins, origin) {
  if (!origin || !allowedOrigins || allowedOrigins.length === 0) return true;
  const o = String(origin).toLowerCase().replace(/\/$/, '');
  return allowedOrigins.some((pattern) => {
    const p = String(pattern).toLowerCase().trim().replace(/\/$/, '');
    if (p === '*' || p === o) return true;
    // "https://*.example.com" or "*.example.com"
    const m = p.match(/^(?:(https?):\/\/)?\*\.(.+)$/);
    if (!m) return false;
    const [, scheme, base] = m;
    let u;
    try { u = new URL(o); } catch (_) { return false; }
    if (scheme && u.protocol !== scheme + ':') return false;
    return u.hostname === base || u.hostname.endsWith('.' + base);
  });
};

module.exports = mongoose.model('Project', projectSchema);
