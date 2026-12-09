// Shared types for the error-monitoring API (@tracenest/sdk/browser and /node).

export type Level = 'debug' | 'info' | 'warning' | 'error' | 'fatal';

export interface Breadcrumb {
  category?: string;
  message?: string;
  level?: Level;
  data?: Record<string, unknown>;
  timestamp?: string;
}

/** The JSON object sent to POST /api/ingest/events (inside { events: [...] }). */
export interface TraceNestEvent {
  event_id: string;
  timestamp: string;
  platform: 'javascript' | 'node';
  level: Level;
  message: string;
  type?: string;
  stack?: string;
  /** How it was caught: onerror | unhandledrejection | console | fetch | xhr | express | uncaughtException | unhandledRejection | manual */
  mechanism: string;
  url?: string;
  release?: string;
  environment?: string;
  /** Salted SHA-256 of the user id; the raw id is never sent. */
  user?: { id_hash?: string; segment?: string };
  context: Record<string, unknown>;
  tags: Record<string, string>;
  extra?: Record<string, unknown>;
  breadcrumbs: Breadcrumb[];
  /** Overrides automatic grouping on the server. */
  fingerprint?: string[];
  sdk: { name: string; version: string };
}

export interface ErrorOptions {
  /** https://<publicKey>@<host>/<projectId> from the project settings page. */
  dsn: string;
  /** Your app version, e.g. "1.4.0" or a git SHA. Used for release health and regressions. */
  release?: string;
  /** e.g. "production", "staging". */
  environment?: string;
  /** 0..1, fraction of events to send. Default 1. */
  sampleRate?: number;
  /** Edit or drop (return null) an event just before it is queued. Runs after PII scrubbing. */
  beforeSend?: (event: TraceNestEvent) => TraceNestEvent | null;
  /** URLs (string prefix or RegExp) that get a W3C traceparent header (Phase 4). */
  tracePropagationTargets?: Array<string | RegExp>;
  /** Default 20. */
  maxBreadcrumbs?: number;
  /** Browser: report sessions (started/errored/crashed) for release health. Default true; needs `release`. */
  autoSessionTracking?: boolean;
  /** Set false to install no automatic hooks (manual capture only). */
  autoCapture?: boolean;
  /** Set false to make the SDK a no-op. */
  enabled?: boolean;
  debug?: boolean;
  transport?: { batchSize?: number; flushInterval?: number; maxQueue?: number };
}

export interface CaptureContext {
  level?: Level;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  fingerprint?: Array<string | number>;
}

export interface User {
  /** Hashed before sending. */
  id: string | number;
  /** Optional non-identifying label, e.g. "free" / "pro". */
  segment?: string;
}

export interface ErrorClient {
  captureException(err: unknown, ctx?: CaptureContext): string | undefined;
  captureMessage(message: string, levelOrCtx?: Level | CaptureContext): string | undefined;
  setUser(user: User | null): void;
  setTag(key: string, value: string | number | boolean): void;
  addBreadcrumb(crumb: Breadcrumb): void;
  flush(): Promise<void>;
}
