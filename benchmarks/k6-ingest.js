/**
 * k6 load test for error ingestion: POST /api/ingest/events
 *
 *   k6 run benchmarks/k6-ingest.js                       (API at http://localhost:3100)
 *   k6 run -e BASE=https://api.example.com -e DSNS=project=..&key=.. benchmarks/k6-ingest.js
 *
 * Each iteration sends one batch of EVENTS_PER_REQ events (like the SDK does),
 * spread over many projects so the per-project rate limit (10k req/min) isn't
 * what we measure. ~5% of requests deliberately re-send a batch to exercise dedupe.
 *
 * Pass/fail thresholds (CI-friendly): p95 < 100 ms, < 1% failed requests.
 */
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

/** RFC 4122 v4 UUID (inline, so the test needs no remote imports). */
function uuidv4() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

const BASE = __ENV.BASE || 'http://localhost:3100';
const EVENTS_PER_REQ = Number(__ENV.EVENTS_PER_REQ || 10);
const VUS = Number(__ENV.VUS || 50);
const dsns = new SharedArray('dsns', () => (__ENV.DSNS ? __ENV.DSNS.split(',') : JSON.parse(open('./.bench-projects.json'))));

export const options = {
  scenarios: {
    ramp: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: VUS },
        { duration: '30s', target: VUS },
        { duration: '5s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<100'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

const STACK = 'TypeError: Cannot read properties of undefined (reading \'total\')\n' +
  '    at computeTotal (https://shop.example.com/assets/index-3f9a2c1b.js:1:48213)\n' +
  '    at CartPage (https://shop.example.com/assets/index-3f9a2c1b.js:1:50110)';

function batch() {
  return Array.from({ length: EVENTS_PER_REQ }, (_, i) => ({
    event_id: uuidv4(),
    type: 'TypeError',
    message: `TypeError: Cannot read properties of undefined (reading 'total') #${i % 5}`,
    stack: STACK,
    level: 'error',
    release: '1.4.0',
    environment: 'production',
    mechanism: 'onerror',
    url: 'https://shop.example.com/cart',
    breadcrumbs: [{ category: 'ui.click', message: 'button#checkout' }, { category: 'fetch', data: { method: 'GET', url: '/api/cart', status: 200 } }],
    sdk: { name: 'tracenest.javascript', version: '1.2.0' },
  }));
}

let last = null;

export default function () {
  const dsn = dsns[Math.floor(Math.random() * dsns.length)];
  const retry = last && Math.random() < 0.05; // SDK retry of the previous batch → should be deduped
  const events = retry ? last.events : batch();
  const res = http.post(`${BASE}/api/ingest/events?${retry ? last.dsn : dsn}`, JSON.stringify({ events }), {
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
  });
  check(res, {
    'status is 202': (r) => r.status === 202,
    'dedupe works on retries': (r) => !retry || (r.json('data.duplicates') === EVENTS_PER_REQ),
  });
  last = { events, dsn: retry ? last.dsn : dsn }; // a retry goes to the SAME project
}
