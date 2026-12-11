'use strict';

/**
 * Builds the browser bundles with esbuild (a dev-only dependency; the
 * published SDK itself still has zero runtime dependencies):
 *
 *   dist/browser.mjs        ES module, for bundlers (import from '@tracenest/sdk/browser')
 *   dist/browser.cjs        CommonJS, for bundlers that use require()
 *   dist/tracenest.min.js   IIFE for a <script> tag, exposes window.TraceNest
 *
 * `--check-size` fails the build if the minified+gzipped script is over 10 KB.
 */

const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const entry = path.join(root, 'src/browser.js');
const out = (f) => path.join(root, 'dist', f);
const LIMIT_BYTES = 10 * 1024;

const common = { entryPoints: [entry], bundle: true, minify: true, target: ['es2018'], platform: 'browser', legalComments: 'none' };

async function main() {
  await Promise.all([
    esbuild.build({ ...common, entryPoints: [path.join(root, 'src/browser.esm.mjs')], format: 'esm', outfile: out('browser.mjs') }),
    esbuild.build({ ...common, format: 'cjs', outfile: out('browser.cjs') }),
    esbuild.build({ ...common, format: 'iife', globalName: 'TraceNest', outfile: out('tracenest.min.js') }),
  ]);

  const min = fs.readFileSync(out('tracenest.min.js'));
  const gz = zlib.gzipSync(min, { level: 9 }).length;
  console.log(`tracenest.min.js: ${(min.length / 1024).toFixed(1)} KB minified, ${(gz / 1024).toFixed(2)} KB gzipped (limit 10 KB)`);

  // The dashboard's Bug Lab page (dashboard/public/bug-lab.html) serves its own
  // copy, so a live demo needs nothing installed and no CDN.
  const dashPublic = path.join(root, '..', 'dashboard', 'public');
  if (fs.existsSync(dashPublic)) fs.copyFileSync(out('tracenest.min.js'), path.join(dashPublic, 'tracenest.min.js'));

  if (process.argv.includes('--check-size') && gz > LIMIT_BYTES) {
    console.error('Bundle is over the 10 KB gzip budget.');
    process.exit(1);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
