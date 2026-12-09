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

### Deprecated (still works; removal planned for 2.0)
- `flushEvery`: use `flushInterval`.
- `client.errorHandler()` for error tracking: use `expressErrorHandler()`. It creates grouped Issues instead of an error-level log line.

### Unchanged
- Every 1.1 export, option and behaviour of the log client (`tracenest()`, `createClient()`, `init({ apiKey })`, `/api/ingest/batch`).

### Requires
- A TraceNest server with `POST /api/ingest/events` (added in the next server release).
