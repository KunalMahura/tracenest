// ES-module entry for bundlers. The SDK source is CommonJS (so Node can load it
// without a build step); this file re-exports it as named ES exports so that
//   import * as TraceNest from '@tracenest/sdk/browser'
//   import { init, captureException } from '@tracenest/sdk/browser'
// both work.
import sdk from './browser.js';

export const init = sdk.init;
export const captureException = sdk.captureException;
export const captureMessage = sdk.captureMessage;
export const setUser = sdk.setUser;
export const setTag = sdk.setTag;
export const addBreadcrumb = sdk.addBreadcrumb;
export const flush = sdk.flush;
export const getClient = sdk.getClient;
export const SDK_VERSION = sdk.SDK_VERSION;
export default sdk;
