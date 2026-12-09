'use strict';

// Pure unit tests: no database, no Redis.
const { parseStack, normalizeMessage, normalizeFile, computeFingerprint, isInApp } = require('../src/services/fingerprint');

const V8_STACK = `TypeError: Cannot read properties of undefined (reading 'total')
    at computeTotal (https://shop.example.com/assets/index-3f9a2c1b.js:1:48213)
    at Array.map (<anonymous>)
    at CartPage (https://shop.example.com/assets/index-3f9a2c1b.js:1:50110)
    at renderWithHooks (https://shop.example.com/assets/vendor-9a8b7c6d.js:1:1200)
    at node_modules/react-dom/cjs/react-dom.development.js:100:5`;

const GECKO_STACK = `computeTotal@https://shop.example.com/assets/index-3f9a2c1b.js:1:48213
CartPage@https://shop.example.com/assets/index-3f9a2c1b.js:1:50110
@https://shop.example.com/assets/index-3f9a2c1b.js:1:99`;

const NODE_STACK = `Error: Order 1234 not found
    at OrderService.find (/app/src/services/order.js:42:11)
    at async handler (/app/src/routes/orders.js:17:5)
    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`;

describe('parseStack', () => {
  it('parses V8 frames and marks library/runtime frames as not in-app', () => {
    const f = parseStack(V8_STACK);
    expect(f[0]).toMatchObject({ function: 'computeTotal', line: 1, column: 48213, inApp: true });
    // "at Array.map (<anonymous>)" has no file:line:col, so it carries no location and is skipped
    expect(f.map((x) => x.function)).toEqual(['computeTotal', 'CartPage', 'renderWithHooks', '?']);
    expect(f[f.length - 1].inApp).toBe(false); // node_modules
  });

  it('parses Firefox/Safari frames, including anonymous ones', () => {
    const f = parseStack(GECKO_STACK);
    expect(f).toHaveLength(3);
    expect(f[0].function).toBe('computeTotal');
    expect(f[2].function).toBe('?');
  });

  it('parses Node frames incl. async and node: internals', () => {
    const f = parseStack(NODE_STACK);
    expect(f[0]).toMatchObject({ function: 'OrderService.find', file: '/app/src/services/order.js', line: 42, inApp: true });
    expect(f[1]).toMatchObject({ function: 'handler', inApp: true });
    expect(f[2].inApp).toBe(false);
    expect(f[3].inApp).toBe(false);
    expect(isInApp('node:internal/x')).toBe(false);
  });

  it('returns [] for missing or garbage stacks', () => {
    expect(parseStack(undefined)).toEqual([]);
    expect(parseStack('no frames here')).toEqual([]);
  });
});

describe('normalizeMessage', () => {
  it('replaces variable data with placeholders', () => {
    expect(normalizeMessage('Order 1234 for kunal@x.com failed at https://api.x.com/v1/o/9'))
      .toBe('Order <n> for <email> failed at <url>');
    expect(normalizeMessage('User 550e8400-e29b-41d4-a716-446655440000 / 65f0c0ffee65f0c0ffee1234 missing'))
      .toBe('User <uuid> / <hex> missing');
  });

  it('keeps the HTTP status so 404 and 500 stay separate', () => {
    expect(normalizeMessage('HTTP 500: GET /api/orders/42')).toBe('HTTP 500: GET /api/orders/<n>');
    expect(normalizeMessage('HTTP 404: GET /api/orders/42')).toBe('HTTP 404: GET /api/orders/<n>');
  });
});

describe('normalizeFile', () => {
  it('drops origin, query string and bundle content hashes', () => {
    expect(normalizeFile('https://cdn.x.com/assets/index-3f9a2c1b.js?v=2')).toBe('/assets/index.js');
    expect(normalizeFile('https://staging.x.com/assets/index.abcdef12.js')).toBe('/assets/index.js');
  });
});

describe('computeFingerprint', () => {
  const frames = parseStack(V8_STACK);

  it('groups the same bug with different data into one fingerprint', () => {
    const a = computeFingerprint({ type: 'Error', message: 'Error: Order 1234 not found', frames: parseStack(NODE_STACK) });
    const b = computeFingerprint({ type: 'Error', message: 'Error: Order 9876 not found', frames: parseStack(NODE_STACK) });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.culprit).toBe('OrderService.find (/app/src/services/order.js)');
  });

  it('is stable across deploys (new bundle hash, new host, moved lines)', () => {
    const moved = parseStack(V8_STACK.replace(/3f9a2c1b/g, 'aa11bb22').replace(/shop\.example/g, 'staging.example').replace(/48213/g, '50000'));
    expect(computeFingerprint({ type: 'TypeError', message: 'x', frames }).fingerprint)
      .toBe(computeFingerprint({ type: 'TypeError', message: 'x', frames: moved }).fingerprint);
  });

  it('separates different bugs', () => {
    const a = computeFingerprint({ type: 'TypeError', message: 'x is undefined', frames });
    const b = computeFingerprint({ type: 'TypeError', message: 'y is undefined', frames });
    const c = computeFingerprint({ type: 'RangeError', message: 'x is undefined', frames });
    expect(new Set([a.fingerprint, b.fingerprint, c.fingerprint]).size).toBe(3);
  });

  it('honours a custom fingerprint, with {{ default }} expansion', () => {
    const custom1 = computeFingerprint({ message: 'anything', frames, fingerprint: ['payment-timeout'] });
    const custom2 = computeFingerprint({ message: 'something else', frames: [], fingerprint: ['payment-timeout'] });
    expect(custom1.fingerprint).toBe(custom2.fingerprint);

    const t1 = computeFingerprint({ message: 'x', frames, fingerprint: ['{{ default }}', 'tenant-a'] });
    const t2 = computeFingerprint({ message: 'x', frames, fingerprint: ['{{ default }}', 'tenant-b'] });
    expect(t1.fingerprint).not.toBe(t2.fingerprint);
  });

  it('prefers source-mapped positions when available', () => {
    const mapped = frames.map((f) => (f.inApp ? { ...f, original: { source: 'src/cart.ts', line: 10, column: 3, name: 'computeTotal' } } : f));
    const r = computeFingerprint({ type: 'TypeError', message: 'x', frames: mapped });
    expect(r.culprit).toBe('computeTotal (src/cart.ts)');
  });
});
