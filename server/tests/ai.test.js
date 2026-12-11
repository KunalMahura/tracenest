'use strict';

/**
 * Phase 6: AI root-cause assistant. The Claude API and GitHub API are mocked
 * (no network, no cost); we check what we SEND (shape, no PII, no key leaks)
 * and how we handle what comes back (structured JSON, caching, rate limits).
 */
process.env.STORAGE = 'memory';
process.env.EVENT_QUEUE = 'memory';

const crypto = require('crypto');
const env = require('../src/config/env');
const { getStore } = require('../src/storage');
const { getEventQueue } = require('../src/queues/eventQueue');
const { processEventJob } = require('../src/services/eventProcessor');
const ai = require('../src/services/ai.service');
const { toRepoPath, stackFiles } = require('../src/services/github.service');
const { getRedis } = require('../src/config/redis');

const store = getStore();
const queue = getEventQueue();
queue.process(processEventJob);
afterAll(() => getRedis().quit());

const TRACE = 'abcdefabcdefabcdefabcdefabcdef12';

/** A fake Claude API that records requests and answers with a tool_use block. */
function fakeClaude(answer = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 1200, output_tokens: 300 },
        content: [{
          type: 'tool_use', id: 'tu_1', name: 'report_root_cause',
          input: { summary: 'Cart total read before items load', likely_cause: 'computeTotal reads order.total on undefined', suggested_fix: 'Guard with optional chaining', confidence: 1.7, evidence: ['frame src/cart.ts:42'], ...answer },
        }],
      }),
    };
  };
  return { impl, calls };
}

async function makeIssue(project) {
  store._addLog({ projectId: project._id, traceId: TRACE, level: 'error', message: 'GET /api/cart 500 for kunal@example.com', statusCode: 500 });
  await queue.add({
    projectId: String(project._id),
    events: [{
      event_id: crypto.randomUUID(), type: 'TypeError', message: 'TypeError: Cannot read properties of undefined (reading total)',
      stack: 'TypeError: x\n    at computeTotal (https://shop.com/assets/app.js:1:10)', release: '2.1.0', environment: 'production',
      breadcrumbs: [{ category: 'fetch', data: { method: 'GET', url: '/api/cart', status: 500, traceId: TRACE } }],
      extra: { userEmail: 'kunal@example.com', authToken: 'Bearer abc.def.ghi' },
    }],
  });
  await queue.drain();
  const { issues } = await store.listIssues(project._id, { status: 'all' });
  return issues[0];
}

describe('AI root-cause assistant', () => {
  const key = 'sk-ant-test-key-never-logged';
  beforeEach(() => { env.ANTHROPIC_API_KEY = key; env.GEMINI_API_KEY = ''; env.AI_RATE_LIMIT_PER_HOUR = 20; });

  it('is off (503) without ANTHROPIC_API_KEY', async () => {
    env.ANTHROPIC_API_KEY = '';
    const project = store._addProject({ userId: 'u', name: 'TEST_ai_off', publicKey: 'pk_off' });
    const issue = await makeIssue(project);
    await expect(ai.analyzeIssue({ project, issue })).rejects.toMatchObject({ status: 503 });
  });

  it('sends a structured, scrubbed request and returns validated JSON', async () => {
    const project = store._addProject({ userId: 'u', name: 'TEST_ai', publicKey: 'pk_ai' });
    const issue = await makeIssue(project);
    const claude = fakeClaude();
    const out = await ai.analyzeIssue({ project, issue, fetchImpl: claude.impl });

    expect(claude.calls).toHaveLength(1);
    const { url, init, body } = claude.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.headers['x-api-key']).toBe(key);
    expect(init.headers['anthropic-version']).toBe(env.ANTHROPIC_VERSION);
    expect(body.model).toBe(env.ANTHROPIC_MODEL);
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'report_root_cause' });
    expect(body.tools[0].input_schema.required).toEqual(['summary', 'likely_cause', 'suggested_fix', 'confidence']);

    const prompt = body.messages[0].content;
    expect(prompt).toContain('computeTotal');         // stack
    expect(prompt).toContain('/api/cart');            // breadcrumbs
    expect(prompt).toContain('GET /api/cart 500');    // trace-correlated backend log
    expect(prompt).toContain('2.1.0');                // release
    expect(prompt).not.toContain('kunal@example.com'); // PII scrubbed (event extra AND backend log)
    expect(prompt).not.toContain('abc.def.ghi');
    expect(prompt).not.toContain(key);

    expect(out.cached).toBe(false);
    expect(out.result).toMatchObject({ summary: 'Cart total read before items load', confidence: 1 }); // clamped 1.7 → 1
    expect(out.usage.input_tokens).toBe(1200);
  });

  it('caches per fingerprint (second call costs nothing); refresh re-runs', async () => {
    const project = store._addProject({ userId: 'u', name: 'TEST_ai_cache', publicKey: 'pk_cache' });
    const issue = await makeIssue(project);
    const claude = fakeClaude();
    await ai.analyzeIssue({ project, issue, fetchImpl: claude.impl });
    const again = await ai.analyzeIssue({ project, issue, fetchImpl: claude.impl });
    expect(again.cached).toBe(true);
    expect(claude.calls).toHaveLength(1);
    await ai.analyzeIssue({ project, issue, refresh: true, fetchImpl: claude.impl });
    expect(claude.calls).toHaveLength(2);
  });

  it('rate-limits per project per hour (429)', async () => {
    env.AI_RATE_LIMIT_PER_HOUR = 2;
    const project = store._addProject({ userId: 'u', name: 'TEST_ai_rate', publicKey: 'pk_rate' });
    const issue = await makeIssue(project);
    const claude = fakeClaude();
    await ai.analyzeIssue({ project, issue, refresh: true, fetchImpl: claude.impl });
    await ai.analyzeIssue({ project, issue, refresh: true, fetchImpl: claude.impl });
    await expect(ai.analyzeIssue({ project, issue, refresh: true, fetchImpl: claude.impl })).rejects.toMatchObject({ status: 429 });
    expect(claude.calls).toHaveLength(2);
  });

  it('maps API failures and missing tool output to clear errors', async () => {
    const failing = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'invalid x-api-key' } }) });
    await expect(ai.callClaude('{}', { fetchImpl: failing })).rejects.toMatchObject({ status: 502, message: 'Claude API error: invalid x-api-key' });
    const noTool = async () => ({ ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: 'hi' }] }) });
    await expect(ai.callClaude('{}', { fetchImpl: noTool })).rejects.toMatchObject({ status: 502 });
  });

  it('supports free Google Gemini API when GEMINI_API_KEY is set', async () => {
    env.ANTHROPIC_API_KEY = '';
    env.GEMINI_API_KEY = 'AIza-test-gemini-key';
    const project = store._addProject({ userId: 'u', name: 'TEST_ai_gemini', publicKey: 'pk_gem' });
    const issue = await makeIssue(project);

    const gemCalls = [];
    const fakeGemini = async (url, init) => {
      gemCalls.push({ url, init, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          modelVersion: 'gemini-2.5-flash',
          usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 200 },
          candidates: [{ content: { parts: [{ text: JSON.stringify({
            summary: 'Null dereference in computeTotal',
            likely_cause: 'order is undefined before cart loads',
            suggested_fix: 'Use order?.total ?? 0',
            confidence: 0.92,
            evidence: ['TypeError at computeTotal'],
            files_to_check: ['src/cart.ts'],
          }) }] } }],
        }),
      };
    };

    const out = await ai.analyzeIssue({ project, issue, fetchImpl: fakeGemini });
    expect(gemCalls).toHaveLength(1);
    expect(gemCalls[0].url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL}:generateContent`);
    expect(gemCalls[0].init.headers['x-goog-api-key']).toBe('AIza-test-gemini-key');
    expect(gemCalls[0].body.generationConfig.responseMimeType).toBe('application/json');
    expect(out.result).toMatchObject({ summary: 'Null dereference in computeTotal', confidence: 0.92 });
    expect(out.usage).toEqual({ input_tokens: 900, output_tokens: 200 });
    env.GEMINI_API_KEY = '';
  });
});

describe('suspect commits (GitHub)', () => {
  it('maps stack/source-map paths to repository paths', () => {
    expect(toRepoPath('webpack://shop/./src/cart.ts')).toBe('src/cart.ts');
    expect(toRepoPath('../src/cart.ts')).toBe('src/cart.ts');
    expect(toRepoPath('/app/src/services/order.js')).toBe('src/services/order.js');
    expect(stackFiles([
      { inApp: true, file: 'https://x/app.js', original: { source: 'webpack://a/./src/cart.ts' } },
      { inApp: false, file: '/app/node_modules/express/x.js' },
      { inApp: true, file: '/app/src/routes/orders.js' },
    ])).toEqual(['src/cart.ts', 'src/routes/orders.js']);
  });

  it('includes commits touching stack files in the prompt when GITHUB_TOKEN + repo are set', async () => {
    env.ANTHROPIC_API_KEY = 'k'; env.GITHUB_TOKEN = 'ghp_test'; env.AI_RATE_LIMIT_PER_HOUR = 20;
    const project = store._addProject({ userId: 'u', name: 'TEST_ai_gh', publicKey: 'pk_gh', githubRepo: 'kunal/shop' });
    store._addLog({ projectId: project._id, message: 'noop' });
    await queue.add({ projectId: String(project._id), events: [{ event_id: crypto.randomUUID(), message: 'Order failed', type: 'Error', stack: 'Error: x\n    at handler (/app/src/routes/orders.js:17:5)' }] });
    await queue.drain();
    const { issues } = await store.listIssues(project._id, { status: 'all' });

    const ghCalls = [];
    const githubFetch = async (url, init) => {
      ghCalls.push({ url, auth: init.headers.Authorization });
      return { ok: true, json: async () => [{ sha: 'a1b2c3d4e5f6', html_url: 'https://github.com/kunal/shop/commit/a1b2c3d', commit: { message: 'Refactor order handler\n\nlong body', author: { name: 'Kunal', date: '2026-12-01T10:00:00Z' } } }] };
    };
    const claude = fakeClaude();
    const out = await ai.analyzeIssue({ project, issue: issues[0], fetchImpl: claude.impl, githubFetch });

    expect(ghCalls[0].url).toMatch(/^https:\/\/api\.github\.com\/repos\/kunal\/shop\/commits\?path=src%2Froutes%2Forders\.js/);
    expect(ghCalls[0].auth).toBe('Bearer ghp_test');
    expect(out.suspectCommits[0]).toMatchObject({ shortSha: 'a1b2c3d', message: 'Refactor order handler', file: 'src/routes/orders.js' });
    expect(claude.calls[0].body.messages[0].content).toContain('Refactor order handler');
    env.GITHUB_TOKEN = '';
  });
});
