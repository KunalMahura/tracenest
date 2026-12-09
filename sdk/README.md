# @tracenest/sdk

Zero-dependency Node.js SDK for [TraceNest](https://github.com/KunalMahura/tracenest): request tracing, structured logs and error monitoring for **Express**, **plain `node:http`**, and anything else that runs on Node.

- No dependencies, only Node's own `http`/`https`
- Batches logs in memory and sends them in the background, so it never blocks your requests
- If TraceNest is unreachable, logs are retried later. The buffer has a size cap, so an outage can't use up your app's memory
- Never throws from logging calls, and never takes over your process signals
- TypeScript types included

## 1. Get an API key

1. Sign up on your TraceNest dashboard.
2. Open **Projects**, then **New project**.
3. Copy the API key (`tn_…`). It's shown **once**.

## 2. Install

```bash
npm install @tracenest/sdk
```

```bash
# .env
TRACENEST_API_KEY=tn_your_key_here
TRACENEST_HOST=https://your-tracenest-api.example.com
```

## 3. Add it to your app

### Express (2 lines)

```js
const { tracenest } = require('@tracenest/sdk');
app.use(tracenest({ apiKey: process.env.TRACENEST_API_KEY, host: process.env.TRACENEST_HOST }));
```

Register it **before** your routes. Each request is recorded with method, route (`/users/:id`), status code and duration. 5xx responses are logged as `error`, and 4xx responses as `warn`.

To also capture stack traces of errors thrown in routes, add the error handler **after** your routes:

```js
const mw = tracenest({ apiKey: process.env.TRACENEST_API_KEY, host: process.env.TRACENEST_HOST });
app.use(mw);
// ...routes...
app.use(mw.client.errorHandler()); // records the error, then calls next(err)
```

### Plain `node:http`

```js
const http = require('http');
const { createClient } = require('@tracenest/sdk');

const tn = createClient({ apiKey: process.env.TRACENEST_API_KEY, host: process.env.TRACENEST_HOST });

http.createServer(tn.wrap((req, res) => {
  res.end('hello');
})).listen(3000);
```

### Fastify, Koa, Next.js API routes and others

All of these run on Node's `http` module, so pass the raw request and response objects to `trackRequest`:

```js
// Fastify
fastify.addHook('onRequest', async (request, reply) => tn.trackRequest(request.raw, reply.raw));

// Koa
app.use(async (ctx, next) => { tn.trackRequest(ctx.req, ctx.res); await next(); });
```

### Logging any event

Use these anywhere: background jobs, queues, cron tasks, CLIs.

```js
tn.info('User signed up', { userId: 42 });
tn.warn('Cache miss storm', { hitRate: 0.12 });
tn.error('Payment failed', { orderId: 'A-1009' });

tn.captureException(err, { jobId });     // logs err with its stack trace

tn.capture({                              // full control over every field
  level: 'warn',
  message: 'Slow query',
  endpoint: 'db:users.find',
  durationMs: 812,
  meta: { rows: 5000 },
});
```

Or set up one shared client and import the helpers from anywhere:

```js
const tracenestSdk = require('@tracenest/sdk');
tracenestSdk.init({ apiKey: process.env.TRACENEST_API_KEY, host: process.env.TRACENEST_HOST });

// elsewhere
const { info, captureException } = require('@tracenest/sdk');
info('Job finished', { durationMs: 1200 });
```

### Graceful shutdown

Logs are flushed every 5 seconds and when the process exits on its own. If you handle `SIGTERM` yourself, flush before exiting:

```js
process.on('SIGTERM', async () => {
  await tn.shutdown();   // sends everything still buffered
  process.exit(0);
});
```

## Error monitoring (1.2.0+)

Errors are captured automatically and grouped into **Issues** on the dashboard. Each project has a **DSN** (Projects → Settings), for example:

```
https://<publicKey>@your-tracenest-api.example.com/<projectId>
```

The public key in the DSN can only *send* events to that one project, so it's safe to include in browser code. Keep the secret `tn_…` API key on your servers.

### Browser

```bash
npm install @tracenest/sdk
```

```js
import * as TraceNest from '@tracenest/sdk/browser';

TraceNest.init({
  dsn: 'https://<publicKey>@api.example.com/<projectId>',
  release: '1.4.0',            // your app version or git SHA
  environment: 'production',
  sampleRate: 1.0,             // 0..1
  beforeSend(event) {          // edit or drop (return null) any event
    return event;
  },
});

TraceNest.setUser({ id: currentUser.id });   // the id is hashed before it's sent
```

Or with a script tag (exposes `window.TraceNest`):

```html
<script src="https://unpkg.com/@tracenest/sdk@1.2.0/dist/tracenest.min.js"></script>
<script>TraceNest.init({ dsn: '…', release: '1.4.0' });</script>
```

**Captured automatically:** uncaught errors, unhandled promise rejections, `console.error`, and `fetch`/`XMLHttpRequest` failures (status ≥ 400, network errors and timeouts).
**Breadcrumbs:** the last 20 clicks, page navigations and network calls are attached to every event.
**Size:** about 5 KB gzipped.

### Node.js

```js
const TraceNest = require('@tracenest/sdk/node');
TraceNest.init({ dsn: process.env.TRACENEST_DSN, release: process.env.GIT_SHA, environment: 'production' });

// ...your routes...
app.use(TraceNest.expressErrorHandler());   // after your routes; it calls next(err)
```

**Captured automatically:** `uncaughtException` and `unhandledRejection`. If the SDK is the only listener for these events, it keeps Node's default behaviour: it sends the event (waiting at most 2 s), prints the error and exits with code 1. If your app has its own handler, the SDK only reports the error and your handler decides what happens next.

You can also use the main entry point with both products at once:

```js
const TraceNest = require('@tracenest/sdk');
TraceNest.init({ apiKey: process.env.TRACENEST_API_KEY, dsn: process.env.TRACENEST_DSN });
```

### Link frontend errors to backend logs (trace correlation)

When the browser calls your own API, the SDK can add a W3C `traceparent` header. The Node SDK on your server reads it, and every log and error of that request gets the same trace id. On the issue page, TraceNest then shows the backend logs of the exact request that failed.

```js
// Browser: only these URLs get the header (opt-in)
TraceNest.init({ dsn, tracePropagationTargets: ['https://api.shop.com', /^\/api\//] });
```

```js
// Server (Express): first middleware
const TraceNest = require('@tracenest/sdk');
app.use(TraceNest.tracenest({ apiKey: process.env.TRACENEST_API_KEY }));   // request logs carry traceId
app.use(require('@tracenest/sdk/node').requestHandler());               // errors carry trace_id (if you use the dsn too)
```

If your API is on another origin, allow the header in CORS. Otherwise the browser's preflight request blocks the call:

```js
app.use(cors({ origin: 'https://shop.com', allowedHeaders: ['Content-Type', 'Authorization', 'traceparent'] }));
```

The header goes **only** to URLs that match `tracePropagationTargets`. A string matches when the URL contains it; a RegExp is tested against the full URL. With no targets set, no header is added.

### Manual capture

```js
TraceNest.captureException(err, { tags: { feature: 'checkout' }, extra: { orderId } });
TraceNest.captureMessage('Payment provider slow', 'warning');
TraceNest.captureException(err, { fingerprint: ['payment-timeout'] }); // custom grouping
```

### Release health (sessions)

When `release` is set, the browser SDK reports one **session** per page load: `started`, then `errored` on the first error and `crashed` on the first unhandled error. Each state is sent at most once, and sessions are never sampled. The Releases page uses them to show **crash-free sessions %**, errors per session, users and new issues for each version, and it flags a release that got worse than the one before it. To turn this off, set `autoSessionTracking: false`.

### Privacy (PII scrubbing)

Every event is scrubbed **before it leaves the app**:

- Email addresses become `[email]`.
- Bearer/Basic tokens, JWTs and `tn_…` keys become `[Filtered]`.
- Values of keys like `password`, `token`, `secret`, `apiKey`, `authorization`, `cookie` and `session` are removed, including in headers.
- Secret query parameters (`?token=`, `?code=`, `?access_token=`, `?signature=` …) are removed from URLs.
- User ids are sent only as a salted SHA-256 hash. Emails, usernames and IP addresses from `setUser` are never sent.

### Reliability

- Events are batched and retried with exponential backoff (1 s, 2 s, 4 s … up to 60 s). The SDK honours `Retry-After`.
- The queue is capped at 100 events, so an outage can't grow your app's memory without limit.
- Anything still queued when a tab closes is sent with `navigator.sendBeacon`.
- The SDK never throws into your app, and its own requests are never captured.

## Options (logs client)

| Option          | Default                                  | Description |
|-----------------|------------------------------------------|-------------|
| `apiKey`        | `TRACENEST_API_KEY`                      | Project API key. **Required.** |
| `host`          | `TRACENEST_HOST`, then `http://localhost:3000` | Base URL of the TraceNest API. |
| `service`       | `TRACENEST_SERVICE`                      | Added to every log as `meta.service`. |
| `environment`   | `NODE_ENV`                               | Added to every log as `meta.environment`. |
| `flushInterval` | `5000`                                   | Milliseconds between flushes. |
| `batchSize`     | `50`                                     | Flush early once this many logs are buffered (max 1000). |
| `maxBufferSize` | `10000`                                  | Logs held in memory. The oldest are dropped beyond this. |
| `timeout`       | `5000`                                   | HTTP timeout in milliseconds. |
| `ignorePaths`   | `['/health', '/healthz', '/favicon.ico']` | Request paths that are never recorded. |
| `enabled`       | `true`                                   | `false` turns the SDK into a no-op (useful in tests). |
| `debug`         | `false`                                  | Print SDK diagnostics to stderr. |
| `onError`       | none                                     | `(err) => void`, called when a batch fails to send. |

## Quotas

Each project has a daily log quota, 10,000 by default, which resets at UTC midnight. Every ingest response includes these headers:

```
X-Quota-Limit: 10000
X-Quota-Used: 2341
X-Quota-Remaining: 7659
X-Quota-Reset: 2026-11-25T00:00:00.000Z
```

When the quota runs out, the API returns `429` and the SDK drops that batch instead of retrying it. To see the latest quota and how many logs were dropped, call `tn.stats()`.

## Without the SDK

The SDK is optional. Any language can send logs over HTTP:

```bash
curl -X POST "$TRACENEST_HOST/api/ingest/batch" \
  -H "X-API-Key: $TRACENEST_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"logs":[{"level":"info","message":"Hello from curl","endpoint":"/hello","statusCode":200,"durationMs":12}]}'
```

## License

MIT
