// The one place that talks to Claude (Anthropic API). Used to read invoices and recycle certificates
// (PDFs and scans, with structured JSON output) and to write the dashboard briefing.
//
// The key comes from the environment only (ANTHROPIC_API_KEY in .env); it is never stored in the
// database or shown on a page. The model and effort are chosen in Settings > AI.
const AnthropicSdk = require('@anthropic-ai/sdk');
const settings = require('../../services/settingsService');
const logger = require('../../core/logger');

const Anthropic = AnthropicSdk.default || AnthropicSdk;

const DEFAULT_MODEL = 'claude-opus-5-5';
const MODELS = {
  'claude-opus-5-5': { label: 'Claude Opus 5.5 (most accurate, default)', input: 4, output: 20 },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5 (faster)', input: 2, output: 10 },
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5 (cheapest)', input: 0.1, output: 0.5 }
};
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Server-side refusal fallback (re-runs a declined request on Anthropic's recommended model).
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

class AiError extends Error {
  constructor(message, code = 'ai_error', retryable = false) { super(message); this.code = code; this.retryable = retryable; }
}

let client = null;
let injected = null;      // tests swap in a fake client

function configured() {
  return !!(injected || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

function getClient() {
  if (injected) return injected;
  if (!configured()) throw new AiError('Claude is not set up: add ANTHROPIC_API_KEY to the .env file and restart the app.', 'not_configured');
  if (!client) client = new Anthropic({ maxRetries: 3, timeout: 10 * 60 * 1000 });
  return client;
}

async function config() {
  const model = await settings.get('ai', 'claude_model', DEFAULT_MODEL);
  const effort = await settings.get('ai', 'claude_effort', 'high');
  return { model: MODELS[model] ? model : DEFAULT_MODEL, effort: EFFORTS.includes(effort) ? effort : 'high' };
}

// Turns SDK errors into one message a person can act on. Most specific class first.
function explain(err) {
  if (err instanceof AiError) return err;
  if (err instanceof Anthropic.AuthenticationError) return new AiError('Claude rejected the API key: check ANTHROPIC_API_KEY in .env.', 'auth');
  if (err instanceof Anthropic.PermissionDeniedError) return new AiError('This API key may not use the chosen model: pick another in Settings > AI.', 'permission');
  if (err instanceof Anthropic.RateLimitError) return new AiError('Claude is busy (rate limit): try again in a minute.', 'rate_limit', true);
  if (err instanceof Anthropic.BadRequestError) return new AiError(`Claude could not take this request: ${err.message}`, 'bad_request');
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new AiError('Claude took too long to answer: try again.', 'timeout', true);
  if (err instanceof Anthropic.APIConnectionError) return new AiError('Could not reach Claude (network): check the internet connection or proxy.', 'network', true);
  if (err instanceof Anthropic.APIError) return new AiError(`Claude error ${err.status || ''}: ${err.message}`.trim(), 'api', (err.status || 0) >= 500);
  return new AiError(err && err.message ? err.message : String(err));
}

function textOf(message) {
  return (message.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

function checkStop(message) {
  if (message.stop_reason === 'refusal') throw new AiError('Claude declined to read this document.', 'refusal');
  if (message.stop_reason === 'max_tokens') throw new AiError('The document is too long to read in one go: split it into smaller files.', 'too_long');
}

// One request, streamed (documents can be long), returning the final message.
async function send(params) {
  const { model, effort } = await config();
  const body = { model, max_tokens: 32000, ...params, output_config: { effort, ...(params.output_config || {}) } };
  const c = getClient();
  try {
    const stream = FALLBACK_MODELS.has(body.model)
      ? c.beta.messages.stream({ ...body, betas: [FALLBACK_BETA], fallbacks: 'default' })
      : c.messages.stream(body);
    const message = await stream.finalMessage();
    checkStop(message);
    return message;
  } catch (err) {
    const e = explain(err);
    // Never let anything shaped like a key reach the log.
    logger.warning(`Claude request failed: ${String(e.message).replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]')}`, { code: e.code });
    throw e;
  }
}

// Structured output: Claude's answer must match `schema` (JSON Schema), returned parsed.
async function extractJson({ system, content, schema, maxTokens = 32000, effort = null }) {
  const message = await send({
    max_tokens: maxTokens, system,
    messages: [{ role: 'user', content }],
    output_config: { format: { type: 'json_schema', schema }, ...(EFFORTS.includes(effort) ? { effort } : {}) }
  });
  let data;
  try { data = JSON.parse(textOf(message)); } catch (_) { throw new AiError('Claude returned an answer that could not be read: try again.', 'parse', true); }
  return { data, model: message.model, usage: usageOf(message) };
}

// Plain text (the dashboard briefing).
async function write({ system, prompt, maxTokens = 4000, effort = 'low' }) {
  const message = await send({ max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }], output_config: { effort } });
  return { text: textOf(message).trim(), model: message.model, usage: usageOf(message) };
}

function usageOf(message) {
  const u = message.usage || {};
  return { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0,
    cache_read_input_tokens: u.cache_read_input_tokens || 0, cache_creation_input_tokens: u.cache_creation_input_tokens || 0 };
}

// Rough cost in US dollars from token counts (list prices; for the Settings page only).
function costOf(model, usage) {
  const p = MODELS[model] || MODELS[DEFAULT_MODEL];
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return (input * p.input + (usage.output_tokens || 0) * p.output) / 1e6;
}

// A tiny request that proves the key and the model work.
async function ping() {
  const r = await write({ system: 'Reply with the single word OK.', prompt: 'Connection test.', maxTokens: 200, effort: 'low' });
  return { ok: /ok/i.test(r.text), model: r.model };
}

function _setClient(fake) { injected = fake; }

module.exports = { DEFAULT_MODEL, MODELS, EFFORTS, AiError, configured, config, extractJson, write, ping, costOf, explain, _setClient };
