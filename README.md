# TraceNest

> **Self-hosted error monitoring + log explorer.** A small Sentry/Datadog for developers: it automatically catches bugs in websites and Node apps, groups them into issues, alerts the site owner, links each frontend error to the backend logs of the same request, tracks release health, and explains root causes with AI.

[![Node.js](https://img.shields.io/badge/Node.js-20-green.svg)](https://nodejs.org)
[![MongoDB](https://img.shields.io/badge/MongoDB-7-brightgreen.svg)](https://mongodb.com)
[![Redis](https://img.shields.io/badge/Redis-7-red.svg)](https://redis.io)
[![React](https://img.shields.io/badge/React-19-blue.svg)](https://react.dev)
[![SDK](https://img.shields.io/badge/@tracenest%2Fsdk-1.2.0-orange.svg)](sdk/README.md)
[![Browser SDK](https://img.shields.io/badge/browser%20SDK-6%20KB%20gzip-blueviolet.svg)](sdk/README.md)

---

## What it does

| | Feature | How |
|---|---|---|
| 1 | **Automatic capture** | The SDK catches uncaught errors, unhandled rejections, `console.error`, failed `fetch`/XHR calls (≥ 400, network errors, timeouts) and Node `uncaughtException`/`unhandledRejection`/Express errors. It records breadcrumbs (the last 20 clicks, navigations and network calls) and **scrubs PII before sending**. |
| 2 | **Grouping into issues** | Each event gets a fingerprint: `sha1(type, normalized message, top 3 in-app frames)`. It stays stable across deploys. **Source maps** turn minified stacks back into original files and lines. |
| 3 | **Alerting** | Rules for **new issue**, **spike** (N events in M minutes), **regression** and **errors after a new release**. Alerts go to the **project owner by email**, to Slack, or to an HMAC-signed webhook, with cooldowns and **SSRF protection**. |
| 4 | **Trace correlation** | The browser sends a W3C `traceparent` header, and the Node SDK stamps the same trace id on every backend log. The issue page shows the **backend logs of the exact request that failed**. |
| 5 | **Release health** | Crash-free sessions %, errors per session, users affected and new issues per release. TraceNest compares releases and flags regressions automatically. Issues get a **priority score**. |
| 6 | **AI root cause** | Claude reads the stack with code context, the breadcrumbs, the release, the trace-correlated logs and **suspect commits** from GitHub. It returns `{summary, likely_cause, suggested_fix, confidence}`. |
| 7 | **Quality** | 140+ automated tests, a k6 load test, ESLint in CI, an OpenAPI spec, a Postman collection, Docker Compose, and a demo app with a Bug Lab. |

It still does everything 1.x did: structured logs, a Log Explorer with full-text search, p50/p95/p99 latency, a live feed (SSE), metric alerts and uptime monitors.

---

## Architecture

```mermaid
flowchart LR
  subgraph Customer apps
    B["Website<br/>@tracenest/sdk/browser"]
    N["Node / Express API<br/>@tracenest/sdk"]
  end

  B -- "fetch + traceparent" --> N
  B -- "POST /api/ingest/events<br/>/api/ingest/sessions<br/>(DSN public key, text/plain)" --> API
  N -- "POST /api/ingest/batch (logs, traceId)<br/>POST /api/ingest/events (errors)" --> API

  subgraph TraceNest
    API["Express API<br/>auth · origin check · validation<br/>dedupe · quota · rate limit → 202"]
    Q[("Redis<br/>BullMQ queues · dedupe keys<br/>counters · HyperLogLog · pub/sub")]
    W["Worker<br/>stack parse → source maps → fingerprint<br/>→ group into issue → release health<br/>→ priority → alert rules"]
    M[("MongoDB<br/>Issues · Events (TTL) · Logs (TTL)<br/>Releases · SourceMaps · AlertDeliveries")]
    NT["Notifier<br/>email · Slack · signed webhook<br/>(SSRF-safe, retries, delivery log)"]
    AI["AI assistant<br/>Claude Messages API<br/>+ GitHub suspect commits"]
    D["React dashboard<br/>Issues · Releases · Logs · Alerts · Live feed"]
  end

  API --> Q --> W --> M
  W --> NT
  W -- "pub/sub" --> API -- "SSE" --> D
  D -- "REST + JWT" --> API
  API --> AI
  API --> M
```

**One error's path:**
1. The SDK builds the event and scrubs PII, then sends it in a batch.
2. The API checks the DSN and the allowed origins, validates the batch, drops duplicates (`SET NX` on `event_id`), reserves quota, queues it and returns **202** within milliseconds.
3. The worker resolves source maps, computes the fingerprint and upserts the issue atomically, detecting a regression if it was resolved.
4. The worker updates the release counters and the priority score, then evaluates the alert rules.
5. The notifier emails the owner.
6. The dashboard shows the issue with the original source code, the breadcrumbs, and the backend logs from the same trace.

More detail: [docs/architecture.md](docs/architecture.md)

---

## Quick start (Docker Compose)

```bash
git clone https://github.com/KunalMahura/tracenest.git
cd tracenest
cp .env.example .env            # defaults work locally
docker compose up --build       # mongo, redis, api, worker, dashboard, mailpit
docker compose exec api node scripts/migrate-phase2.js   # once, after upgrading from 1.x
docker compose exec api node scripts/migrate-phase3.js   # default alert rules for existing projects
```

| Service | URL |
|---|---|
| Dashboard | http://localhost:5173 |
| API | http://localhost:3000. Deep health check at `/api/health` |
| Alert emails (Mailpit inbox) | http://localhost:8025 |
| Demo app + **Bug Lab** | http://localhost:4000/bugs.html (`docker compose --profile demo up`) |

### See the whole flow in 2 minutes
1. Register in the dashboard, then create a project. **Copy the API key** (shown once).
2. Under **Projects → Show error monitoring**, copy the **DSN**.
3. Create `demo-app/.env` with:
   - `TRACENEST_API_KEY`
   - `TRACENEST_PROJECT_ID`
   - `TRACENEST_DSN=http://<publicKey>@api:3000/<projectId>`
   - `TRACENEST_BROWSER_DSN=http://<publicKey>@localhost:3000/<projectId>`
4. Run `docker compose --profile demo up --build`, open **http://localhost:4000/bugs.html** and click the buttons.
5. Watch the results:
   - **Issues** appear, grouped, with source-mapped stacks and breadcrumbs.
   - The **new issue** email arrives in Mailpit.
   - "Backend 500" shows **related backend logs** with the same trace id.
   - **Releases** shows the crash-free %.
   - **Analyze with AI** works if `ANTHROPIC_API_KEY` is set.

## Running without Docker

Start MongoDB (27017) and Redis (6379), then:

```bash
cd server && npm install && npm run dev          # API :3000
cd server && npm run worker:dev                  # worker (queues, alerts, uptime, priorities)
cd dashboard && npm install --legacy-peer-deps && npm run dev   # :5173
cd sdk && npm install && npm run build           # browser bundle for the demo
cd demo-app && npm install && npm start          # :4000
```

---

## Using the SDK

```bash
npm install @tracenest/sdk
```

```js
// Browser
import * as TraceNest from '@tracenest/sdk/browser';
TraceNest.init({
  dsn: 'https://<publicKey>@api.example.com/<projectId>',
  release: '1.4.0',
  environment: 'production',
  tracePropagationTargets: ['/api/'],   // add traceparent to YOUR API calls
});
```

```js
// Node / Express
const TraceNest = require('@tracenest/sdk');
TraceNest.init({ apiKey: process.env.TRACENEST_API_KEY, dsn: process.env.TRACENEST_DSN, release: process.env.GIT_SHA });
app.use(TraceNest.tracenest({ apiKey: process.env.TRACENEST_API_KEY })); // request logs with traceId
// ...routes...
app.use(TraceNest.expressErrorHandler());                                // grouped errors
```

Source maps are uploaded in CI after the build:

```bash
TRACENEST_API_KEY=tn_... TRACENEST_HOST=https://api.example.com node server/scripts/upload-sourcemaps.js --release 1.4.0 --dir dist
```

Full SDK docs: [sdk/README.md](sdk/README.md). 1.x code keeps working; see [sdk/CHANGELOG.md](sdk/CHANGELOG.md).

---

## Tests

| Suite | What it covers | Runs where |
|---|---|---|
| `sdk/` (node:test, **45**) | PII scrubbing, DSN, transport backoff/Retry-After/queue cap, browser hooks on a fake `window`, traceparent, sessions, Node crash handling in child processes, 1.x compatibility | anywhere |
| `server/` without MongoDB (Jest + Supertest, **95**) | fingerprinting, ingestion (auth, origins, validation, 413, dedupe, quota), grouping and regressions, source maps, **SSRF** (IPv4/IPv6/mapped/NAT64, DNS pinning, redirects), alert rules and cooldowns, HMAC webhooks, retries, trace correlation, release health, priority, AI (mocked API), deep health | anywhere with Redis |
| `server/` with MongoDB (Jest) | auth, projects, log ingestion, analytics, metric alerts (1.x), and the Mongo issue store (atomic upsert, regression, HyperLogLog users, DSN settings) | CI (MongoDB + Redis services) |

```bash
cd sdk && npm test && npm run lint && npm run size
cd server && npm run lint && npm test
```

CI (`.github/workflows/ci.yml`) runs on every push and PR:
- ESLint for the server and SDK
- the server tests against MongoDB 7 and Redis 7
- the SDK tests
- the 10 KB bundle budget
- the dashboard build

---

## Load test (k6)

`benchmarks/k6-ingest.js` sends SDK-shaped batches (10 events each) to `POST /api/ingest/events`. Batches are spread over 20 projects, and about 5% are deliberate retries, which must be deduped.

```bash
REDIS_HOST=localhost node benchmarks/bench-server.js     # real API, Redis + BullMQ, no MongoDB writes in the request
k6 run -e VUS=25 benchmarks/k6-ingest.js
```

Measured on a 2-vCPU cloud VM, with k6, Redis and the API all on the same machine (Node 22, k6 0.57). Each run lasted 45 s, including a 10 s ramp-up.

| Virtual users | Requests/s | Events/s | p50 | p95 | Failed | Dedupe check |
|---:|---:|---:|---:|---:|---:|---:|
| 10 | 553 | ~5,500 | 13 ms | **25 ms** | 0 % | 100 % |
| 25 | 624 | ~6,200 | 32 ms | **57 ms** | 0 % | 100 % |
| 50 | 634 | ~6,300 | 65 ms | 113 ms | 0 % | 100 % |

Throughput levels off at about **6,300 events/s**: the 2 vCPUs are saturated, so extra users only add queueing time. Up to about 25 concurrent senders, the API stays within the **p95 < 100 ms** threshold. Grouping (the MongoDB work) happens in the worker, outside the request path. Older log-ingestion and query benchmarks are in [docs/benchmark-results.md](docs/benchmark-results.md).

---

## Security notes

- **Two keys per project.** The secret `tn_…` key is stored only as a SHA-256 hash and is used by servers and CI. The public DSN key can only submit events, and only from the **allowed origins**.
- **PII scrubbing** runs twice, in the SDK and on the server. It removes emails, bearer tokens, JWTs, passwords, auth headers, cookies and query-string secrets. User ids are sent only as salted hashes.
- **Webhooks:**
  - **SSRF**: http/https only; private, loopback, link-local, CGNAT, multicast and reserved addresses are blocked for IPv4 and IPv6; the connection is pinned to the checked IP; redirects aren't followed; requests time out.
  - **Delivery**: requests are HMAC-SHA256 signed, retried with backoff, and logged.
- **AI**: the key comes only from `ANTHROPIC_API_KEY`. The context is scrubbed again and capped at 24 KB, results are cached per issue, and each project has an hourly limit.
- **Ownership** is checked on every project-scoped route. Other users' projects return 404.

---

## Docs

- 🏛️ [Architecture](docs/architecture.md)
- 📖 [REST API reference](docs/api.md) · 🧾 [OpenAPI 3 spec](docs/openapi.yaml) · 📮 [Postman collection](docs/TraceNest.postman_collection.json)
- 📦 [SDK](sdk/README.md) · [Changelog](sdk/CHANGELOG.md)
- 📈 [Benchmarks](docs/benchmark-results.md)

<details>
<summary><b>Viva / interview notes</b></summary>

**Why queue instead of writing to MongoDB in the request?** The API only validates, dedupes, reserves quota and queues the batch, all in Redis, so it returns 202 in milliseconds even under load. The worker does the slow work: source maps, grouping and database writes. BullMQ retries a failed job with backoff, and a retried job skips events that were already stored.

**How does grouping work?** `sha1(type | normalized message | top 3 in-app frames as file:function)`.
- Numbers, UUIDs, URLs and emails in the message are replaced with placeholders.
- File paths lose their origin and their bundle hash.
- Line numbers aren't used, so editing code doesn't split an issue.
- Source-mapped frames are preferred when available.

**How is double counting avoided?**
- Redis `SET NX` on `event_id` stops SDK retries from being counted twice.
- A unique index on `(projectId, eventId)` is a second guard.
- The issue is updated by a single atomic `findOneAndUpdate` upsert.
- A regression is a conditional update (`status: 'resolved'` → `'open'`), so exactly one worker reports it.

**How is alert spam prevented?** `SET alertcd:<rule>:<issue> NX EX <cooldown>`: the first worker to set the key sends the alert, and the others skip it until the key expires.

**Why HyperLogLog for users affected?** It counts distinct users with about 0.8% error in 12 KB of memory, whether 10 or 10 million users are affected. Storing every user id would grow without limit.

**How does the trace id get from the browser to backend logs?** The browser SDK adds `traceparent: 00-<traceId>-<spanId>-01`, but only to `tracePropagationTargets`, so third-party APIs don't fail CORS preflight. The Node middleware parses it and keeps it in `AsyncLocalStorage`, so every log and error in that request carries the trace id, even across `await`.

**Why is the browser SDK sent as `text/plain`?** It makes the request a CORS "simple request", so there's no preflight and each batch takes one round trip. `sendBeacon` can't set headers either, so the public key goes in the query string.

**What do crash-free sessions measure?** Each page load is one session. The SDK reports `started`, then `errored` and `crashed` at most once each. The server sums these per release per hour, and crash-free = 1 − crashed / started. Flags need at least 20 sessions, so tiny samples don't cause false alarms.

**How does the AI return reliable JSON?** The request defines one tool with a JSON schema, and `tool_choice` forces Claude to call it. The answer is the tool's `input` object, which is validated and clamped before use.

</details>

---

## License
MIT
