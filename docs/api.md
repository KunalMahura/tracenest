# TraceNest — REST API Reference

Base URL: `http://localhost:3000`

---

## Authentication

### 1. Register User
`POST /api/auth/register`
Creates a new developer account.

**Request Body:**
```json
{
  "name": "Jane Developer",
  "email": "jane@company.com",
  "password": "strongPassword123"
}
```
**Response (201 Created):**
```json
{
  "success": true,
  "data": {
    "token": "eyJhbGciOi...",
    "user": {
      "_id": "6adcf5799759bc500c5d74ca",
      "name": "Jane Developer",
      "email": "jane@company.com"
    }
  }
}
```

### 2. Login
`POST /api/auth/login`
Authenticates and returns a JWT token.

**Request Body:**
```json
{
  "email": "jane@company.com",
  "password": "strongPassword123"
}
```

---

## Projects Management

All project endpoints require the header: `Authorization: Bearer <JWT>`

### 1. Create Project
`POST /api/projects`

**Request Body:**
```json
{
  "name": "Payment Gateway Service",
  "description": "Production billing and checkout APIs"
}
```
**Response (201 Created):**
```json
{
  "success": true,
  "data": {
    "project": {
      "_id": "6adcf5799759bc500c5d74cb",
      "name": "Payment Gateway Service",
      "apiKeyPrefix": "tn_4233af"
    },
    "apiKey": "tn_4233af265068abcd1cf88e0c8c027db8cb7a292926c3f7df",
    "warning": "Store your API key now — it cannot be retrieved again"
  }
}
```

### 2. List Projects
`GET /api/projects`
Returns all projects belonging to the current user.

### 3. Regenerate API Key
`POST /api/projects/:id/regenerate-key`
Invalidates the existing key and generates a new secret.

---

## Log Ingestion

All ingest endpoints require the header: `X-API-Key: <apiKey>`

### 1. Ingest Single Log
`POST /api/ingest`

**Request Body:**
```json
{
  "level": "error",
  "message": "Payment gateway timeout after 5000ms",
  "endpoint": "/api/checkout",
  "method": "POST",
  "statusCode": 504,
  "durationMs": 5002.4,
  "stack": "Error: Timeout at Gateway.charge...",
  "meta": { "userId": 4281, "cartId": "cart_991" }
}
```
**Response (202 Accepted):**
```json
{
  "success": true,
  "data": { "queued": 1 }
}
```

### 2. Batch Ingest
`POST /api/ingest/batch`
Accepts an array of up to 1,000 log objects.

**Response (202 Accepted):**
```json
{
  "success": true,
  "data": { "queued": 50 }
}
```

### 3. NDJSON Stream Ingest
`POST /api/ingest/stream`
Stream newline-delimited JSON payloads directly into the parser without buffering memory.

---

## Log Explorer & Search

Requires header: `Authorization: Bearer <JWT>`

### `GET /api/logs`
**Query Parameters:**
| Parameter | Type | Default | Description |
|---|---|---|---|
| `projectId` | String | *required* | Target project ID |
| `range` | String | `1h` | Named range: `15m`, `1h`, `6h`, `24h`, `7d`, `30d` |
| `level` | String | *optional* | Filter: `error`, `warn`, `info`, `debug` |
| `statusCode` | Number | *optional* | Filter by exact status code (e.g. `500`) |
| `q` | String | *optional* | Full-text substring search across messages |
| `cursor` | String | *optional* | Keyset cursor for next page pagination |
| `limit` | Number | `50` | Maximum items to return (max 200) |

---

## Analytics & Aggregations

Requires header: `Authorization: Bearer <JWT>`

### 1. Overview Summary
`GET /api/analytics/overview?projectId=<id>&range=1h`
Returns total request count, error count, error rate percentage, and p50, p95, p99 latency percentiles.

### 2. Request Throughput Time-Series
`GET /api/analytics/throughput?projectId=<id>&range=1h&buckets=30`
Returns time-bucketed request and error counts for area charts.

### 3. Top Slowest Endpoints
`GET /api/analytics/top-endpoints?projectId=<id>&range=1h&limit=10`
Returns routes ranked by highest average latency.

### 4. Top Failing Endpoints
`GET /api/analytics/top-failing?projectId=<id>&range=1h&limit=10`
Returns routes ranked by total error occurrences.

---

## Alerts

Requires header: `Authorization: Bearer <JWT>`

### 1. Create Alert Rule
`POST /api/alerts/rules`

**Request Body:**
```json
{
  "projectId": "6adcf5799759bc500c5d74ca",
  "name": "High Error Rate (>5%)",
  "conditionType": "error_rate",
  "threshold": 5,
  "windowMinutes": 5,
  "webhookUrl": "https://hooks.slack.com/services/..."
}
```

### 2. List Alert Rules
`GET /api/alerts/rules?projectId=<id>`

### 3. List Triggered Alerts
`GET /api/alerts?projectId=<id>&resolved=false`

### 4. Resolve Alert
`PATCH /api/alerts/:id/resolve`

---

## Real-Time SSE Stream

### `GET /api/sse?projectId=<id>&token=<jwt>`
Establishes a persistent Server-Sent Events connection. Emits:
- `event: log` — Real-time incoming logs.
- `event: alert` — Fired when an alert rule condition is breached.


---

## Error Monitoring (Issues)

### 1. Ingest error events (used by the SDK)
`POST /api/ingest/events?project=<projectId>&key=<publicKey>`. No JWT; the public key comes from the project's DSN (`https://<publicKey>@host/<projectId>`).

- Body: `{ "events": [ { "event_id": "<uuid>", "message": "...", "type": "TypeError", "stack": "...", "level": "error", "release": "1.4.0", "environment": "production", "breadcrumbs": [...], "user": { "id_hash": "..." }, "fingerprint": ["optional"] } ] }`
- Content-Type: `text/plain` or `application/json`. Maximum `MAX_EVENT_PAYLOAD_KB` (200 KB) and 100 events per request.
- Responses:
  - `202 { accepted, duplicates, quota }`
  - `401`: bad DSN
  - `403`: origin not allowed
  - `413`: payload too large
  - `422`: validation failed
  - `429`: daily event quota reached (sent with `Retry-After`)
- Events with an `event_id` already received in the last 24 h are dropped (dedupe).

### 2. Project DSN and allowed origins (JWT)
- `GET /api/projects/:id/dsn` returns `{ dsn, publicKey, allowedOrigins }`.
- `PATCH /api/projects/:id/settings` with body `{ "allowedOrigins": ["https://shop.example.com", "*.example.com"], "dailyEventQuota": 5000 }`.
- `POST /api/projects/:id/rotate-public-key` issues a new DSN. The old one stops working within 30 s.

### 3. Issues (JWT, project owner only)
- `GET /api/projects/:projectId/issues?status=open|resolved|ignored|all&q=&sort=lastSeen|priority|count|users|firstSeen&release=&page=&limit=`
- `GET /api/projects/:projectId/issues/:issueId` returns `{ issue, latestEvent }`. The event's `frames[].original` holds the source-mapped position.
- `GET /api/projects/:projectId/issues/:issueId/events?limit=20`
- `PATCH /api/projects/:projectId/issues/:issueId` with body `{ "status": "resolved" | "ignored" | "open" }`.

### 4. Source maps (secret API key, for CI)
- `POST /api/sourcemaps` with header `X-API-Key: tn_…` and body `{ "release": "1.4.0", "file": "assets/index-3f9a.js", "map": <source map JSON> }`. Maximum 20 MB. CLI: `node server/scripts/upload-sourcemaps.js --release 1.4.0 --dir dist`.
- `GET /api/sourcemaps?release=1.4.0` lists the maps uploaded for that release.

### Grouping (fingerprint)
`sha1(type | normalized message | top 3 in-app frames as file:function)`.
- Normalizing the message replaces numbers, UUIDs, hex ids, URLs and emails with placeholders, but keeps the status code in `HTTP 500: …` messages.
- File paths lose their origin, query string and bundle hash.
- An SDK `fingerprint` array overrides this; `{{ default }}` expands to the automatic value.

### Retention
- Raw events: `EVENT_TTL_DAYS` (30).
- Source maps: `SOURCEMAP_TTL_DAYS` (90).
- Issues are kept. Run `node scripts/migrate-phase2.js` once after upgrading.


---

## Alerting (issue rules, channels, delivery log)

### Rule types (`POST /api/alerts/rules`, JWT)
| conditionType | fires when | uses |
|---|---|---|
| `new_issue` | a fingerprint is seen for the first time | — |
| `regression` | a **resolved** issue happens again | `cooldownMinutes` |
| `issue_spike` | one issue gets ≥ `threshold` events in `windowMinutes` | `threshold`, `windowMinutes`, `cooldownMinutes` |
| `new_release_errors` | a release has ≥ `threshold` errors within `windowMinutes` of its first event | `threshold` (default 1), `windowMinutes` (default 60) |
| `error_rate`, `p95_latency`, `p99_latency`, `request_count` | metric rules over logs (unchanged from 1.x) | `threshold`, `windowMinutes` |

Channel fields:
- `emailEnabled`: default `true`. Emails the project owner.
- `emailTo`: extra recipients.
- `slackWebhookUrl`
- `webhookUrl`
- `environment`: an optional filter.

New projects get two default rules, "New issue" and "Resolved issue came back". For existing projects, run `node scripts/migrate-phase3.js`.

### Other endpoints
- `POST /api/alerts/rules/:id/test` sends a test notification on every channel of the rule.
- `GET /api/alerts/deliveries?projectId=` returns the delivery log: channel, masked target, `success|failed|skipped`, attempts, error. Entries are kept for 30 days.

### Anti-spam
Before an alert fires, the worker runs `SET alertcd:<rule>:<issue> NX EX cooldown` in Redis. Only the worker that wins that SET sends the alert.
- An issue alerts at most once per cooldown, even with parallel workers.
- `new_release_errors` alerts once per release.
- Issues marked **ignored** never alert.

### Webhook security
- **SSRF**: URLs are checked when the rule is saved, and again before every send.
  - Only http/https, and no credentials in the URL.
  - The DNS answer must not contain private, loopback, link-local, CGNAT, multicast or reserved IPv4/IPv6 addresses.
  - The connection goes to the IP that was checked, so DNS rebinding can't swap it.
  - Redirects are not followed. Requests time out after 5 s.
- **Retries**: on network errors, 429 and 5xx, after 0.5 s, 2 s and 8 s. Other 4xx responses are not retried.
- **Signature**: every generic webhook carries these headers:
  - `X-TraceNest-Event`
  - `X-TraceNest-Delivery`: a unique id per delivery
  - `X-TraceNest-Timestamp`
  - `X-TraceNest-Signature: sha256=<hex>`, where the hex value is `HMAC_SHA256(webhookSecret, timestamp + "." + rawBody)`

Verify it like this (Node.js):

```js
const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(`${req.headers['x-tracenest-timestamp']}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-tracenest-signature']))
  && Math.abs(Date.now() / 1000 - Number(req.headers['x-tracenest-timestamp'])) < 300;
```

The webhook body still contains `alert` and `rule` as in 1.x, without the secret. It adds `kind`, `project`, `issue` and `release`.


---

## Trace correlation

- Logs accept `traceId`, a 32-hex W3C trace id, either at the top level or in `meta.traceId`. SDK 1.2 sets it automatically from the incoming `traceparent` header.
- `GET /api/logs?projectId=&traceId=<32 hex>` returns every log of one request. The time range is ignored for this filter.
- `GET /api/projects/:projectId/issues/:issueId/related-logs` returns `{ traceIds, logs }`. These are the backend logs whose trace id matches one of the issue's last 10 events, either from the event's own `trace_id` or from its network breadcrumbs.


---

## Release health

### Sessions (used by the browser SDK)
`POST /api/ingest/sessions?project=<id>&key=<publicKey>` with body `{ "sessions": [ { "sid": "<uuid>", "status": "started|errored|crashed", "release": "1.4.0", "environment": "production", "did": "<user hash>" } ] }`.
- Returns `202 { accepted, duplicates }`.
- Duplicate `(sid, status)` pairs are ignored. Sessions do not count against the event quota.

### Releases (JWT, project owner)
- `GET /api/projects/:projectId/releases?environment=` returns the releases newest-first. Each one has:
  - `started`, `errored`, `crashed`
  - `crashFreeRate` = 1 − crashed / started
  - `erroredRate`, `errorsPerSession`, `errorEvents`
  - `newIssues`, `regressedIssues`
  - `users` (approximate, from a HyperLogLog)
  - `previous`, `flags[]`, `isRegression`
- Flags compare a release with the one released before it. Rate-based flags need at least 20 sessions on both sides.
  - `crash_free_drop`: crash-free % fell by at least 2 percentage points.
  - `error_rate_up`: errors per session rose by at least 50%.
  - `error_events_up`: when there's no session data, error events at least doubled.
  - `regressions`: resolved issues came back in this release.
  - `new_issues`: issues first seen in this release.
- `GET /api/projects/:projectId/releases/compare?a=1.0.0&b=1.1.0` returns `{ a, b, delta, newInB, regressedInB }`.
- `GET /api/projects/:projectId/releases/:release/issues` returns `{ newIssues, regressed }`.

### Issue priority
`sort=priority` on the issues list. Priority is calculated as:

```
priority = 10·log10(1 + events) + 20·log10(1 + users) + 25·e^(−hours since last seen / 24) + 15 (seen in latest release) + 10 (open regression) + 10 fatal / 5 error
```

The worker recomputes priorities every 10 minutes, because the recency part decays over time.


---

## AI root-cause assistant

- `GET /api/projects/:projectId/issues/:issueId/analysis` returns `{ analysis | null, configured }`.
- `POST /api/projects/:projectId/issues/:issueId/analyze[?refresh=1]` returns `{ analysis: { result, suspectCommits, model, usage, cached } }`.
  - `result` is `{ summary, likely_cause, suggested_fix, confidence (0–1), evidence[], files_to_check[] }`.
  - Errors: `503` if `ANTHROPIC_API_KEY` isn't set, `429` once `AI_RATE_LIMIT_PER_HOUR` is reached for the project, `502` on a Claude API error.

How it works:
- The request goes to the Claude Messages API with a single tool, `report_root_cause`, whose input is defined by a JSON schema. `tool_choice` forces that tool, so the answer is always structured JSON.
- The context sent includes:
  - the source-mapped stack with code lines
  - the last 20 breadcrumbs
  - the release
  - up to 30 backend logs with the same trace id
  - suspect commits
- That context is scrubbed for PII again and capped at 24 KB.
- Results are cached per fingerprint for 30 days.
- **Suspect commits** need `GITHUB_TOKEN` on the server and the project setting `githubRepo` (`owner/repo`). They are the recent commits that touched the in-app files in the stack trace.
