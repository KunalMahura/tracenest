'use strict';

/**
 * AI root-cause assistant (Phase 6).
 *
 *   issue → build context (stack + code, breadcrumbs, release, related backend
 *           logs, suspect commits) → scrub PII → Claude Messages API
 *         → structured JSON { summary, likely_cause, suggested_fix, confidence }
 *         → cache per fingerprint
 *
 * Design decisions (viva notes):
 *   - No SDK dependency: one HTTPS POST to /v1/messages with Node's built-in fetch.
 *   - Structured output: we give Claude ONE tool, `report_root_cause`, with a
 *     JSON schema, and force it with tool_choice. The answer arrives as the
 *     tool's `input` object, already in our shape; no parsing of free text.
 *   - Privacy: everything sent is scrubbed again (emails, tokens, secrets) and
 *     size-capped; user ids are already hashes. The API key comes only from
 *     the ANTHROPIC_API_KEY env var and is never logged or stored.
 *   - Cost control: cached per fingerprint (same bug → same answer), a
 *     per-project hourly limit in Redis, and max_tokens on the reply.
 */

const env = require('../config/env');
const logger = require('../utils/logger');
const { getRedis } = require('../config/redis');
const { getStore } = require('../storage');
const { scrub } = require('../utils/scrub');
const { findSuspectCommits } = require('./github.service');

const MAX_CONTEXT_CHARS = 24000;
const TOOL_NAME = 'report_root_cause';

const TOOL = {
  name: TOOL_NAME,
  description: 'Report the most likely root cause of the production error and how to fix it.',
  input_schema: {
    type: 'object',
    properties: {
      summary:        { type: 'string', description: 'One or two sentences: what is going wrong, in plain language.' },
      likely_cause:   { type: 'string', description: 'The most likely root cause, pointing at specific code/lines from the context.' },
      suggested_fix:  { type: 'string', description: 'Concrete fix: what to change and where. Code snippets allowed.' },
      confidence:     { type: 'number', minimum: 0, maximum: 1, description: '0..1, how sure you are given the evidence.' },
      evidence:       { type: 'array', items: { type: 'string' }, description: 'Short facts from the context that support the cause.' },
      files_to_check: { type: 'array', items: { type: 'string' } },
    },
    required: ['summary', 'likely_cause', 'suggested_fix', 'confidence'],
  },
};

const SYSTEM = [
  'You are a senior software engineer doing root-cause analysis of a production error for the app owner.',
  'You receive JSON context: the error, its stack trace (source-mapped where available, with code lines),',
  'breadcrumbs (user actions and network calls right before the error), release info, backend logs from',
  'the same request (trace correlation) and recent commits touching the files involved.',
  'Base your answer only on this evidence. If the evidence is thin, say so and lower confidence.',
  'Prefer the app\'s own code over library internals. Be specific and brief.',
  'Always answer by calling the report_root_cause tool.',
].join(' ');

class AiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function isConfigured() {
  return Boolean(env.ANTHROPIC_API_KEY || env.GEMINI_API_KEY);
}

/** Keeps the most useful parts when the context is too big: drop logs, then breadcrumbs, then frames. */
function capSize(ctx) {
  let json = JSON.stringify(ctx);
  const shrink = [
    () => { ctx.backend_logs = (ctx.backend_logs || []).slice(0, 10); },
    () => { ctx.breadcrumbs = (ctx.breadcrumbs || []).slice(-10); },
    () => { ctx.stack = (ctx.stack || []).slice(0, 5); },
    () => { ctx.raw_stack = ctx.raw_stack && ctx.raw_stack.slice(0, 2000); },
  ];
  for (const step of shrink) {
    if (json.length <= MAX_CONTEXT_CHARS) break;
    step();
    json = JSON.stringify(ctx);
  }
  return json.length > MAX_CONTEXT_CHARS ? json.slice(0, MAX_CONTEXT_CHARS) : json;
}

/** Builds the (scrubbed) context sent to the model. Exported for tests. */
async function buildContext(projectId, issue, { suspectCommits = [] } = {}) {
  const store = getStore();
  const [event] = await store.listEvents(projectId, issue._id, { limit: 1 });
  const traceIds = event ? [event.traceId, ...(event.breadcrumbs || []).map((c) => c && c.data && c.data.traceId)].filter(Boolean) : [];
  const logs = traceIds.length ? await store.findLogsByTraceIds(projectId, [...new Set(traceIds)], { limit: 30 }) : [];

  const frames = ((event && event.frames) || []).filter((f) => f.inApp).slice(0, 10).map((f) => (f.original ? {
    function: f.original.name || f.function, file: f.original.source, line: f.original.line,
    code: f.original.lines ? f.original.lines.map((l, i) => `${f.original.firstLine + i}${f.original.firstLine + i === f.original.line ? '>' : ' '} ${l}`).join('\n') : undefined,
  } : { function: f.function, file: f.file, line: f.line, column: f.column }));

  const ctx = {
    error: { title: issue.title, type: issue.type, culprit: issue.culprit, level: issue.level, mechanism: event && event.mechanism, url: event && event.url },
    impact: { events: issue.count, users_affected: issue.usersAffected, first_seen: issue.firstSeen, last_seen: issue.lastSeen, status: issue.status, regressed: Boolean(issue.regressedAt) },
    release: { first: issue.firstRelease, latest: issue.lastRelease, all: (issue.releases || []).slice(-10), environment: event && event.environment },
    runtime: event && event.context,
    stack: frames,
    raw_stack: frames.length ? undefined : event && event.stack && event.stack.slice(0, 4000),
    breadcrumbs: ((event && event.breadcrumbs) || []).slice(-20).map((c) => ({ category: c.category, message: c.message, data: c.data, level: c.level })),
    backend_logs: logs.map((l) => ({ time: l.timestamp, level: l.level, message: l.message, endpoint: l.endpoint, status: l.statusCode, duration_ms: l.durationMs, stack: l.stack && String(l.stack).slice(0, 1500) })),
    // "by", not "author": the PII scrubber removes any key containing "auth"
    suspect_commits: suspectCommits.map((c) => ({ sha: c.shortSha, message: c.message, by: c.author, date: c.date, file: c.file })),
    extra: event && event.extra,
  };
  // Second PII pass on everything, whatever its source (logs were written by the customer's code).
  return capSize(scrub(JSON.parse(JSON.stringify(ctx)), 0));
}

/** One call to the Claude Messages API. fetchImpl is injectable for tests. */
async function callClaude(contextJson, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${env.ANTHROPIC_API_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': env.ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: env.ANTHROPIC_MODEL,
      max_tokens: 1500,
      system: SYSTEM,
      tools: [TOOL],
      tool_choice: { type: 'tool', name: TOOL_NAME },
      messages: [{ role: 'user', content: `Analyze this production error. Context (JSON):\n${contextJson}` }],
    }),
    signal: AbortSignal.timeout(60000),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Never echo request headers (the key); only the API's error message.
    const msg = (body.error && body.error.message) || `HTTP ${res.status}`;
    throw new AiError(res.status === 429 ? 429 : 502, `Claude API error: ${msg}`);
  }
  const block = (body.content || []).find((c) => c.type === 'tool_use' && c.name === TOOL_NAME);
  if (!block || !block.input) throw new AiError(502, 'Claude did not return a structured analysis');
  return { result: normalizeResult(block.input), usage: body.usage, model: body.model || env.ANTHROPIC_MODEL };
}

/** One call to the Google Gemini generateContent API (free-tier friendly). */
async function callGemini(contextJson, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${env.GEMINI_API_URL}/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': env.GEMINI_API_KEY,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts: [{ text: `Analyze this production error. Return JSON only matching the schema. Context (JSON):\n${contextJson}` }] }],
      generationConfig: {
        maxOutputTokens: 1500,
        responseMimeType: 'application/json',
        responseSchema: TOOL.input_schema,
      },
    }),
    signal: AbortSignal.timeout(60000),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body.error && body.error.message) || `HTTP ${res.status}`;
    throw new AiError(res.status === 429 ? 429 : 502, `Gemini API error: ${msg}`);
  }
  const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new AiError(502, 'Gemini did not return a structured analysis');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AiError(502, 'Gemini returned invalid JSON');
  }
  const u = body.usageMetadata;
  const usage = u ? { input_tokens: u.promptTokenCount || 0, output_tokens: u.candidatesTokenCount || 0 } : undefined;
  return { result: normalizeResult(parsed), usage, model: body.modelVersion || env.GEMINI_MODEL };
}

/** Defensive: guarantee the documented shape and types. */
function normalizeResult(r) {
  const str = (v) => (typeof v === 'string' ? v.slice(0, 4000) : '');
  const conf = Number(r.confidence);
  return {
    summary: str(r.summary),
    likely_cause: str(r.likely_cause),
    suggested_fix: str(r.suggested_fix),
    confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0,
    evidence: Array.isArray(r.evidence) ? r.evidence.slice(0, 10).map(str) : [],
    files_to_check: Array.isArray(r.files_to_check) ? r.files_to_check.slice(0, 10).map(str) : [],
  };
}

/** Per-project hourly limit (Redis fixed window). */
async function checkRateLimit(projectId) {
  const key = `ai:rate:${projectId}:${Math.floor(Date.now() / 3600000)}`;
  const [[, n]] = await getRedis().multi().incr(key).expire(key, 3600).exec();
  if (n > env.AI_RATE_LIMIT_PER_HOUR) {
    throw new AiError(429, `AI analysis limit reached (${env.AI_RATE_LIMIT_PER_HOUR} per hour for this project). Try again later.`);
  }
}

/**
 * Returns the cached analysis, or creates one.
 * @param {{ project: object, issue: object, refresh?: boolean, fetchImpl?: Function, githubFetch?: Function }} p
 */
async function analyzeIssue({ project, issue, refresh = false, fetchImpl, githubFetch }) {
  const store = getStore();
  if (!refresh) {
    const cached = await store.getAiAnalysis(project._id, issue.fingerprint);
    if (cached) return { ...cached, cached: true };
  }
  if (!isConfigured()) throw new AiError(503, 'AI analysis is not configured on this server (set GEMINI_API_KEY or ANTHROPIC_API_KEY).');
  await checkRateLimit(project._id);

  const [latest] = await store.listEvents(project._id, issue._id, { limit: 1 });
  const since = issue.firstSeen ? new Date(new Date(issue.firstSeen).getTime() - 14 * 24 * 3600 * 1000) : undefined;
  const suspectCommits = latest ? await findSuspectCommits({ repo: project.githubRepo, frames: latest.frames, since, fetchImpl: githubFetch }) : [];

  const context = await buildContext(project._id, issue, { suspectCommits });
  const started = Date.now();
  const callModel = env.ANTHROPIC_API_KEY ? callClaude : callGemini;
  const { result, usage, model } = await callModel(context, { fetchImpl });
  logger.info(`[ai] analyzed issue ${issue._id} with ${model} in ${Date.now() - started}ms (${usage ? `${usage.input_tokens}+${usage.output_tokens} tokens` : 'usage n/a'})`);

  const saved = await store.saveAiAnalysis({
    projectId: project._id, fingerprint: issue.fingerprint, issueId: issue._id, model, result, suspectCommits, usage,
  });
  return { ...saved, cached: false };
}

module.exports = { analyzeIssue, buildContext, callClaude, callGemini, normalizeResult, isConfigured, AiError, TOOL };
