#!/usr/bin/env node
'use strict';

/**
 * Uploads every *.map file in a build folder to TraceNest for one release.
 * Zero dependencies. Run it in CI right after your production build:
 *
 *   TRACENEST_API_KEY=tn_... TRACENEST_HOST=https://api.example.com \
 *     node upload-sourcemaps.js --release 1.4.0 --dir dist
 *
 * The map for dist/assets/index-3f9a.js.map is stored as "assets/index-3f9a.js",
 * which is the path the browser reports in stack traces.
 *
 * Tip: don't deploy the .map files to your public site; upload them here and
 * delete them from dist/ before publishing, so your original source stays private.
 */

const fs = require('fs');
const path = require('path');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const release = arg('release') || process.env.TRACENEST_RELEASE;
const dir = path.resolve(arg('dir') || 'dist');
const host = (process.env.TRACENEST_HOST || 'http://localhost:3000').replace(/\/$/, '');
const apiKey = process.env.TRACENEST_API_KEY;

if (!release || !apiKey) {
  console.error('Usage: TRACENEST_API_KEY=tn_... node upload-sourcemaps.js --release <version> --dir <build dir>');
  process.exit(1);
}

function walk(d) {
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.map') ? [path.join(d, e.name)] : []);
}

(async () => {
  const maps = walk(dir);
  if (!maps.length) { console.error(`No .map files under ${dir}`); process.exit(1); }
  let failed = 0;
  for (const file of maps) {
    const rel = path.relative(dir, file).split(path.sep).join('/');
    const res = await fetch(`${host}/api/sourcemaps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify({ release, file: rel, map: fs.readFileSync(file, 'utf8') }),
    });
    const ok = res.status === 201;
    if (!ok) failed++;
    console.log(`${ok ? '✓' : '✗'} ${rel}${ok ? '' : ` (HTTP ${res.status}: ${(await res.text()).slice(0, 200)})`}`);
  }
  process.exit(failed ? 1 : 0);
})();
