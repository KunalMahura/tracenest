# Changelog

## 1.2.0

### Added
- **Error monitoring** with a DSN (`https://<publicKey>@host/<projectId>`):
  - `@tracenest/sdk/browser`: automatic capture of uncaught errors, unhandled rejections, `console.error`, fetch/XHR failures (≥ 400, network errors, timeouts); breadcrumbs for the last 20 clicks, navigations and network calls; `sendBeacon` flush on page hide. About 5 KB gzipped. ESM, CJS and `<script>` builds.
  - `@tracenest/sdk/node`: automatic capture of `uncaughtException` and `unhandledRejection` (keeps Node's crash-and-exit behaviour); `expressErrorHandler()`.
  - `init({ dsn, release, environment, sampleRate, beforeSend, tracePropagationTargets })`, `captureException`, `captureMessage`, `setUser`, `setTag`, `addBreadcrumb`.
  - PII scrubbing before sending (emails, tokens, JWTs, passwords, auth headers, query-string secrets); user ids are sent only as a salted SHA-256 hash.
  - Batching, exponential-backoff retry, `Retry-After` support, bounded queue.
- `init()` on the main entry accepts `dsn` in addition to (or instead of) `apiKey`.

- **Trace correlation (W3C Trace Context):**
  - Browser: `tracePropagationTargets` adds a `traceparent` header to matching fetch/XHR calls. Failed calls and network breadcrumbs carry the `trace_id`.
  - Node: `requestHandler()` continues the incoming trace using AsyncLocalStorage, and errors carry its `trace_id`.
  - The 1.x `tracenest()` middleware and `wrap()` now stamp `traceId` on request logs and on any log written while handling the request. No code changes are needed.

- **Release health:** browser session tracking (`autoSessionTracking`, on by default when `release` is set). It sends `started`, `errored` and `crashed` updates to `/api/ingest/sessions`.

### Deprecated (still works; removal planned for 2.0)
- `flushEvery`: use `flushInterval`.
- `client.errorHandler()` for error tracking: use `expressErrorHandler()`. It creates grouped Issues instead of an error-level log line.

### Unchanged
- Every 1.1 export, option and behaviour of the log client (`tracenest()`, `createClient()`, `init({ apiKey })`, `/api/ingest/batch`).

### Requires
- A TraceNest server with `POST /api/ingest/events` (added in the next server release).
