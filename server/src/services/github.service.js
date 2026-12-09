'use strict';

/**
 * Suspect commits (optional): "which recent commits touched the files in
 * this stack trace?" Uses the GitHub REST API:
 *   GET /repos/{owner}/{repo}/commits?path=<file>&since=<date>&per_page=5
 *
 * Needs GITHUB_TOKEN (read-only access to the repo is enough) and the
 * project's `githubRepo` setting ("owner/repo"). Without them it returns [].
 */

const env = require('../config/env');
const logger = require('../utils/logger');

const MAX_FILES = 5;

/**
 * Source paths from source maps / stack traces → repository paths:
 *   "webpack://shop/./src/cart.ts" → "src/cart.ts"
 *   "../src/cart.ts"               → "src/cart.ts"
 *   "/app/src/services/order.js"   → "src/services/order.js"   (assumes the repo is at /app or similar)
 */
function toRepoPath(source) {
  let p = String(source || '')
    .replace(/^webpack:\/\/[^/]*\//, '')
    .replace(/^[a-z]+:\/\/[^/]+\//i, '')
    .replace(/^(\.\.?\/)+/, '')
    .replace(/[?#].*$/, '');
  // Cut to the first well-known source folder; "src" wins over "app" so
  // "/app/src/x.js" (a Docker WORKDIR) becomes "src/x.js".
  for (const root of ['src', 'lib', 'packages', 'server', 'client', 'app']) {
    const m = p.match(new RegExp(`(?:^|/)(${root}/.*)$`));
    if (m) { p = m[1]; break; }
  }
  return p.replace(/^\/+/, '');
}

/** In-app frames → distinct repo paths, innermost first. */
function stackFiles(frames) {
  const files = [];
  for (const f of frames || []) {
    if (!f.inApp) continue;
    const path = toRepoPath(f.original ? f.original.source : f.file);
    if (path && !/node_modules/.test(path) && !files.includes(path)) files.push(path);
    if (files.length >= MAX_FILES) break;
  }
  return files;
}

/**
 * @param {{ repo: string, frames: object[], since?: Date, fetchImpl?: Function }} p
 * @returns {Promise<{ sha, shortSha, message, author, date, url, file }[]>}
 */
async function findSuspectCommits({ repo, frames, since, fetchImpl = fetch }) {
  if (!env.GITHUB_TOKEN || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return [];
  const files = stackFiles(frames);
  const out = [];
  const seen = new Set();
  for (const file of files) {
    const qs = new URLSearchParams({ path: file, per_page: '5' });
    if (since) qs.set('since', new Date(since).toISOString());
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/commits?${qs}`, {
        headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'TraceNest' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) { logger.warn(`[github] ${res.status} for ${file}`); continue; }
      for (const c of await res.json()) {
        if (seen.has(c.sha)) continue;
        seen.add(c.sha);
        out.push({
          sha: c.sha,
          shortSha: c.sha.slice(0, 7),
          message: String((c.commit && c.commit.message) || '').split('\n')[0].slice(0, 200),
          author: (c.commit && c.commit.author && c.commit.author.name) || (c.author && c.author.login) || 'unknown',
          date: c.commit && c.commit.author && c.commit.author.date,
          url: c.html_url,
          file,
        });
      }
    } catch (err) {
      logger.warn(`[github] commit lookup failed for ${file}: ${err.message}`);
    }
  }
  return out.sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 10);
}

module.exports = { findSuspectCommits, toRepoPath, stackFiles };
