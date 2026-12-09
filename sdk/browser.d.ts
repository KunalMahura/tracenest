// Types for @tracenest/sdk/browser
import type { ErrorOptions, ErrorClient, CaptureContext, Level, User, Breadcrumb } from './errors';
export * from './errors';

export interface BrowserOptions extends ErrorOptions {
  /** Capture console.error calls. Default true. */
  captureConsole?: boolean;
  /** Capture fetch/XHR responses with status >= 400, network errors and timeouts. Default true. */
  captureFailedRequests?: boolean;
}

/** Returns null (and logs once) if the DSN is invalid; never throws. */
export function init(options: BrowserOptions): ErrorClient | null;
export function captureException(err: unknown, ctx?: CaptureContext): string | undefined;
export function captureMessage(message: string, levelOrCtx?: Level | CaptureContext): string | undefined;
export function setUser(user: User | null): void;
export function setTag(key: string, value: string | number | boolean): void;
export function addBreadcrumb(crumb: Breadcrumb): void;
export function flush(): Promise<void>;
export function getClient(): ErrorClient | null;
export const SDK_VERSION: string;
