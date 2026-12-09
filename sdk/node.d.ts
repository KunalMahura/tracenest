// Types for @tracenest/sdk/node
/// <reference types="node" />
import type { IncomingMessage, ServerResponse } from 'http';
import type { ErrorOptions, ErrorClient, CaptureContext, Level, User, Breadcrumb } from './errors';
export * from './errors';

export interface NodeErrorOptions extends ErrorOptions {
  /**
   * When the SDK is the only uncaughtException/unhandledRejection listener it keeps
   * Node's default behaviour: send the event (max 2s), print the error, exit(1).
   * Set false to keep the process alive instead (not recommended). Default true.
   */
  exitOnFatal?: boolean;
}

export function init(options: NodeErrorOptions): ErrorClient;
/** Express error middleware; register after your routes. Calls next(err). */
export function expressErrorHandler(): (err: unknown, req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
export function captureException(err: unknown, ctx?: CaptureContext): string | undefined;
export function captureMessage(message: string, levelOrCtx?: Level | CaptureContext): string | undefined;
export function setUser(user: User | null): void;
export function setTag(key: string, value: string | number | boolean): void;
export function addBreadcrumb(crumb: Breadcrumb): void;
export function flush(): Promise<void>;
export function getClient(): ErrorClient | null;
export const SDK_VERSION: string;
