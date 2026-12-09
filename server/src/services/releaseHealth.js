'use strict';

/**
 * Release health maths, kept pure (no database) so it is easy to test and explain.
 *
 * Per release, from the summed hourly counters:
 *   crashFreeRate    = 1 − crashed / started          (sessions without an unhandled error)
 *   erroredRate      = errored / started              (sessions with any error)
 *   errorsPerSession = errorEvents / started
 *
 * Regression flags, comparing each release with the one released before it:
 *   crash_free_drop   crash-free % fell by ≥ 2 percentage points
 *   error_rate_up     errors per session rose by ≥ 50 %
 *   error_events_up   (no session data) error events at least doubled
 *   regressions       issues that were resolved came back in this release
 *   new_issues        issues first seen in this release (informational)
 * Rate-based flags need ≥ MIN_SESSIONS sessions on both sides, so a release
 * with 3 sessions and 1 crash doesn't raise a false alarm.
 */

const MIN_SESSIONS = 20;
const CRASH_FREE_DROP_PP = 0.02;
const ERROR_RATE_UP = 1.5;

const ratio = (a, b) => (b > 0 ? a / b : null);

function summarize(row) {
  const started = row.started || 0;
  return {
    ...row,
    started,
    crashFreeRate: started ? 1 - (row.crashed || 0) / started : null,
    erroredRate: ratio(row.errored || 0, started),
    errorsPerSession: ratio(row.errorEvents || 0, started),
  };
}

/** @param {object[]} releases summarized, any order; returns them newest-first with `flags`. */
function flagRegressions(releases) {
  const asc = [...releases].sort((a, b) => new Date(a.firstSeen) - new Date(b.firstSeen));
  asc.forEach((r, i) => {
    const prev = asc[i - 1];
    const flags = [];
    if (r.newIssues > 0) flags.push({ type: 'new_issues', message: `${r.newIssues} new issue(s)` });
    if (r.regressedIssues > 0) flags.push({ type: 'regressions', message: `${r.regressedIssues} resolved issue(s) came back` });
    if (prev) {
      const enough = r.started >= MIN_SESSIONS && prev.started >= MIN_SESSIONS;
      if (enough && prev.crashFreeRate - r.crashFreeRate >= CRASH_FREE_DROP_PP) {
        flags.push({ type: 'crash_free_drop', message: `Crash-free sessions ${pct(prev.crashFreeRate)} → ${pct(r.crashFreeRate)}` });
      }
      if (enough && prev.errorsPerSession > 0 && r.errorsPerSession >= prev.errorsPerSession * ERROR_RATE_UP) {
        flags.push({ type: 'error_rate_up', message: `Errors per session ${prev.errorsPerSession.toFixed(2)} → ${r.errorsPerSession.toFixed(2)}` });
      }
      if (!r.started && !prev.started && r.errorEvents >= 10 && r.errorEvents >= 2 * (prev.errorEvents || 0)) {
        flags.push({ type: 'error_events_up', message: `Error events ${prev.errorEvents || 0} → ${r.errorEvents}` });
      }
    }
    r.previous = prev ? prev.release : null;
    r.flags = flags;
    r.isRegression = flags.some((f) => f.type !== 'new_issues');
  });
  return asc.reverse();
}

/** Side-by-side numbers for two releases (b compared to a). */
function compare(a, b) {
  const d = (k) => (a[k] == null || b[k] == null ? null : b[k] - a[k]);
  return {
    a, b,
    delta: {
      crashFreeRate: d('crashFreeRate'),
      erroredRate: d('erroredRate'),
      errorsPerSession: d('errorsPerSession'),
      errorEvents: d('errorEvents'),
      users: d('users'),
      started: d('started'),
    },
  };
}

function pct(x) {
  return x == null ? '—' : `${(x * 100).toFixed(1)}%`;
}

/** Start of the UTC hour, used as the counter bucket key. */
function hourBucket(date = new Date()) {
  const d = new Date(date);
  d.setUTCMinutes(0, 0, 0);
  return d;
}

module.exports = { summarize, flagRegressions, compare, hourBucket, MIN_SESSIONS };
