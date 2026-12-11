'use strict';

/**
 * Demo backend for the dashboard's Bug Lab page (dashboard/public/bug-lab.html).
 *
 * The Bug Lab lets anyone see the full flow from the deployed site, with
 * nothing to install: the page loads the browser SDK with THEIR project's DSN,
 * and its "backend" buttons call these endpoints on the TraceNest API.
 *
 *   POST /api/demo/checkout?project=&key=   → writes 3 backend logs into
 *        the caller's project (stamped with the browser's W3C trace id), then
 *        answers 502 like a real checkout whose payment provider is down.
 *        The browser SDK reports the failed call with the same trace id, so the
 *        issue page shows "Related backend logs".
 *   GET  /api/demo/slow                             → answers after 4 s
 *        (the Bug Lab aborts it after 1 s → "request timed out" issue).
 *
 * Auth is the project's public DSN key, like event ingestion. The logs count
 * against the project's normal daily log quota.
 */

const { enqueueLogBatch } = require('../queues/logQueue');
const { normalizeLog } = require('../services/ingest.service');
const { reserveQuota } = require('../services/quota.service');

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

async function demoCheckout(req, res, next) {
  try {
    const m = String(req.get('traceparent') || '').toLowerCase().match(TRACEPARENT);
    const traceId = m ? m[1] : undefined;
    const orderId = `ord_${Math.floor(1000 + Math.random() * 9000)}`;
    const now = Date.now();

    const logs = [
      { level: 'info', message: `Checkout started for ${orderId}`, method: 'POST', endpoint: '/api/checkout', meta: { service: 'bug-lab-api', orderId }, timestamp: new Date(now - 900) },
      {
        level: 'error', message: 'PaymentProviderTimeout: payment provider did not respond after 3 retries',
        method: 'POST', endpoint: '/api/checkout', meta: { service: 'bug-lab-api', orderId, provider: 'paystub', attempts: 3 },
        stack: 'PaymentProviderTimeout: payment provider did not respond after 3 retries\n    at chargeCard (/app/src/services/payment.js:42:11)\n    at async checkout (/app/src/routes/checkout.js:18:5)',
        timestamp: new Date(now - 100),
      },
      { level: 'error', message: 'POST /api/checkout 502', method: 'POST', endpoint: '/api/checkout', statusCode: 502, durationMs: 812, meta: { service: 'bug-lab-api' }, timestamp: new Date(now) },
    ].map((l) => ({ ...normalizeLog({ ...l, traceId }), timestamp: l.timestamp }));

    const quota = await reserveQuota(req.project, logs.length);
    if (quota.allowed) await enqueueLogBatch(req.project._id, logs);

    res.status(502).json({ success: false, error: 'Payment provider unavailable', data: { orderId, traceId: traceId || null } });
  } catch (err) {
    next(err);
  }
}

async function demoSlow(_req, res) {
  await new Promise((r) => setTimeout(r, 4000));
  res.json({ success: true, data: { slow: true } });
}

module.exports = { demoCheckout, demoSlow };
