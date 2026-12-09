'use strict';

/**
 * Issue priority score: "which bug should I fix first?"
 *
 *   priority = volume + reach + recency + release + severity     (roughly 0–100)
 *
 *   volume   = 10 · log10(1 + events)          1 → 3, 100 → 20, 10k → 40
 *   reach    = 20 · log10(1 + usersAffected)   users weigh 2× events: 1 user hitting
 *                                              a bug 500 times < 50 users once each
 *   recency  = 25 · e^(−hoursSinceLastSeen / 24)   happening now → 25, a day ago → 9,
 *                                              a week ago → ~0 (exponential decay)
 *   release  = +15 if seen in the project's LATEST release (it affects what's live)
 *              +10 more if it is a regression (it was fixed, and came back)
 *   severity = +10 fatal / crash, +5 error, 0 for warning and below
 *
 * Logarithms stop one noisy issue (a million events) from burying everything
 * else; the decay makes stale issues sink without anyone closing them.
 * Recency changes with time, so the worker recomputes scores periodically.
 */

const LEVEL_BOOST = { fatal: 10, error: 5 };

function computePriority(issue, { latestRelease, now = Date.now() } = {}) {
  const volume = 10 * Math.log10(1 + (issue.count || 0));
  const reach = 20 * Math.log10(1 + (issue.usersAffected || 0));
  const hours = issue.lastSeen ? Math.max(0, (now - new Date(issue.lastSeen).getTime()) / 3600000) : 1e6;
  const recency = 25 * Math.exp(-hours / 24);
  let release = 0;
  if (latestRelease && (issue.releases || []).includes(latestRelease)) release += 15;
  if (issue.regressedAt && issue.status === 'open') release += 10;
  const severity = LEVEL_BOOST[issue.level] || 0;
  return Math.round((volume + reach + recency + release + severity) * 10) / 10;
}

module.exports = { computePriority };
