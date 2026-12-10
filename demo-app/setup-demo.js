#!/usr/bin/env node
'use strict';

/**
 * One-time setup for the Bug Lab demo.
 *
 *   node demo-app/setup-demo.js
 *
 * Signs in to your local TraceNest API (asks for your dashboard email and
 * password; nothing is stored except the resulting keys), creates a project
 * called "Bug Lab Demo" (or reuses it), and writes demo-app/.env with:
 *   TRACENEST_API_KEY, TRACENEST_PROJECT_ID   → request logs (secret key)
 *   TRACENEST_DSN                             → server-side errors (Docker host "api")
 *   TRACENEST_BROWSER_DSN                     → browser errors (localhost)
 * Other lines already in .env (e.g. DEMO_PORT) are kept.
 *
 * Then start it:  docker compose --profile demo up -d --build demo
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const API = (process.env.TRACENEST_API || 'http://localhost:3000').replace(/\/$/, '');
const PROJECT_NAME = 'Bug Lab Demo';
const ENV_FILE = path.join(__dirname, '.env');

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (hidden) {
      // Hide the password while it is typed
      rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); else rl.output.write('*'); };
    }
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer.trim()); });
  });
}

async function call(method, url, body, token) {
  const res = await fetch(API + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status}: ${json.error || 'request failed'}`);
  return json.data;
}

function writeEnv(values) {
  const existing = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/) : [];
  const keys = Object.keys(values);
  const kept = existing.filter((l) => l.trim() && !keys.some((k) => l.startsWith(k + '=')));
  const lines = [...kept, ...keys.map((k) => `${k}=${values[k]}`)];
  fs.writeFileSync(ENV_FILE, lines.join('\n') + '\n');
}

(async () => {
  try {
    await call('GET', '/health').catch(() => { throw new Error(`TraceNest API not reachable at ${API}. Is "docker compose up -d" running?`); });

    console.log(`TraceNest setup for the Bug Lab demo (API: ${API})`);
    // Prompts, or TRACENEST_EMAIL / TRACENEST_PASSWORD (if your terminal can't prompt)
    const email = process.env.TRACENEST_EMAIL || await ask('Dashboard email: ');
    const password = process.env.TRACENEST_PASSWORD || await ask('Dashboard password: ', true);
    const { token } = await call('POST', '/api/auth/login', { email, password });

    const { projects } = await call('GET', '/api/projects', null, token);
    let project = projects.find((p) => p.name === PROJECT_NAME);
    let apiKey;
    if (project) {
      // The secret key is only shown once, so get a fresh one for the existing demo project
      apiKey = (await call('POST', `/api/projects/${project._id}/regenerate-key`, null, token)).apiKey;
      console.log(`Reusing project "${PROJECT_NAME}" (new API key issued)`);
    } else {
      const created = await call('POST', '/api/projects', { name: PROJECT_NAME, description: 'Bug Lab demo app (demo-app/)' }, token);
      project = created.project;
      apiKey = created.apiKey;
      console.log(`Created project "${PROJECT_NAME}"`);
    }

    const { publicKey } = await call('GET', `/api/projects/${project._id}/dsn`, null, token);
    writeEnv({
      TRACENEST_HOST: 'http://localhost:3000',
      TRACENEST_API_KEY: apiKey,
      TRACENEST_PROJECT_ID: project._id,
      TRACENEST_DSN: `http://${publicKey}@api:3000/${project._id}`,
      TRACENEST_BROWSER_DSN: `http://${publicKey}@localhost:3000/${project._id}`,
      DEMO_RELEASE: 'demo@1.0.0',
    });
    console.log(`Wrote ${ENV_FILE}`);
    console.log('\nNext:  docker compose --profile demo up -d --build demo');
    console.log('Then open http://localhost:4000/bugs.html and pick "Bug Lab Demo" in the dashboard.');
  } catch (err) {
    console.error(`\nSetup failed: ${err.message}`);
    process.exit(1);
  }
})();
