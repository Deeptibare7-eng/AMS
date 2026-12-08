// The one door to the AI. Every feature that asks Claude something calls this service, never the
// client directly. It
//   - checks that the key is set (.env only) and that the feature is switched on (Settings > AI),
//     and refuses with a plain message otherwise, so each screen can fall back to manual entry;
//   - sends the request through src/ai/llm/claude.js (timeouts, retries, error messages);
//   - checks a structured answer against its JSON Schema again on our side (src/ai/llm/validate.js)
//     and refuses one that doesn't fit, before any of it reaches a page or the database;
//   - writes one line per call to ai_usage_log: feature, model, success, tokens, cost, time. Never
//     the key, the document or the prompt.
// Nothing it returns is saved by itself: the feature shows it, and a person confirms.
const db = require('../core/db');
const settings = require('../services/settingsService');
const claude = require('./llm/claude');
const { validate } = require('./llm/validate');

const { AiError } = claude;

// The switches in Settings > AI. On unless someone turns them off.
const FEATURES = {
  invoice: { label: 'Invoice Extraction', hint: 'Reads laptop invoices on AI Invoice Upload.' },
  recycle: { label: 'Recycle Certificate Reading', hint: 'Reads Green Recycle certificates on Bulk Entry.' },
  joinee: { label: 'Joinee Recommendations', hint: 'The one-line reason next to each recommended laptop.' },
  repair: { label: 'Repair AI', hint: 'Fault category from the remarks, repair or replace.' },
  assistant: { label: 'AI Assistant', hint: 'Plain-English search over the inventory.' },
  insights: { label: 'Insights', hint: 'The AI Overview briefing and the weekly insights.' },
  alerts: { label: 'Alerts', hint: 'Warranty and lifecycle alerts written by the AI.' }
};
const key = feature => `feature_${feature}`;

function feature(name) {
  const f = FEATURES[name];
  if (!f) throw new Error(`Unknown AI feature "${name}"`);
  return f;
}

async function enabled(name) {
  feature(name);
  const v = await settings.get('ai', key(name), '1');
  return !['0', 'false', 'off', ''].includes(String(v).trim().toLowerCase());
}

async function setEnabled(name, on, userId = null) {
  feature(name);
  await settings.set('ai', key(name), on ? '1' : '0', userId);
}

// { feature, label, configured, enabled, ready, reason } for one feature; reason is what the screen
// shows when it can't use the AI (and offers manual entry instead).
async function status(name) {
  const f = feature(name);
  const configured = claude.configured();
  const on = await enabled(name);
  const reason = !configured
    ? 'Claude is not set up: add ANTHROPIC_API_KEY to the .env file and restart the app (Settings > AI).'
    : !on ? `${f.label} is switched off in Settings > AI.` : null;
  return { feature: name, label: f.label, configured, enabled: on, ready: configured && on, reason };
}

async function statuses() {
  return Promise.all(Object.keys(FEATURES).map(status));
}

const redact = s => String(s || '').replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 300);

// One line in ai_usage_log. A missing table (database not migrated yet) never breaks the feature.
async function record(name, { ok, model = null, usage = null, code = null, message = null, ms = null, userId = null }) {
  const u = usage || {};
  const cost = usage && model ? claude.costOf(model, usage) : 0;
  await db.run(`INSERT INTO ai_usage_log (feature, model, ok, error_code, error_message, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, duration_ms, user_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
  [name, model ? String(model).slice(0, 60) : null, ok, code ? String(code).slice(0, 30) : null, message ? redact(message) : null,
    u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0,
    Math.round(cost * 10000) / 10000, ms, userId || null]).catch(() => {});
}

async function call(name, fn, { userId = null, schema = null, requireSwitch = true } = {}) {
  const st = requireSwitch ? await status(name) : { ready: claude.configured(), configured: claude.configured(), reason: 'Claude is not set up: add ANTHROPIC_API_KEY to the .env file and restart the app.' };
  if (!st.ready) throw new AiError(st.reason, st.configured ? 'off' : 'not_configured');
  const started = Date.now();
  let r;
  try {
    r = await fn();
  } catch (err) {
    const e = claude.explain(err);
    const model = await claude.config().then(c => c.model).catch(() => null);
    await record(name, { ok: false, model, code: e.code, message: e.message, ms: Date.now() - started, userId });
    throw e;
  }
  if (schema) {
    const problems = validate(schema, r.data);
    if (problems.length) {
      await record(name, { ok: false, model: r.model, usage: r.usage, code: 'schema', message: problems.slice(0, 3).join('; '), ms: Date.now() - started, userId });
      throw new AiError("Claude's answer did not have the expected format: try again.", 'schema', true);
    }
  }
  await record(name, { ok: true, model: r.model, usage: r.usage, ms: Date.now() - started, userId });
  return r;
}

// Structured answer: { data, model, usage }; data is checked against schema.
async function extractJson(name, { system, content, schema, maxTokens, effort }, { userId = null } = {}) {
  feature(name);
  return call(name, () => claude.extractJson({ system, content, schema, maxTokens, effort }), { userId, schema });
}

// Plain text: { text, model, usage }.
async function write(name, { system, prompt, maxTokens, effort }, { userId = null } = {}) {
  feature(name);
  return call(name, () => claude.write({ system, prompt, maxTokens, effort }), { userId });
}

// Settings > AI "Test connection": needs the key, not a feature switch.
async function ping({ userId = null } = {}) {
  return call('settings', async () => {
    const r = await claude.write({ system: 'Reply with the single word OK.', prompt: 'Connection test.', maxTokens: 200, effort: 'low' });
    return { ok: /ok/i.test(r.text), model: r.model, usage: r.usage };
  }, { userId, requireSwitch: false }).then(r => ({ ok: r.ok, model: r.model }));
}

// Calls per feature over the last `days` days, for Settings > AI.
async function usage(days = 30) {
  const rows = await db.query(`SELECT feature, COUNT(*)::int AS calls, COUNT(*) FILTER (WHERE ok)::int AS ok, COUNT(*) FILTER (WHERE NOT ok)::int AS failed,
      COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens, COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
      COALESCE(SUM(cost_usd), 0)::float AS cost_usd, MAX(created_at) AS last_at
    FROM ai_usage_log WHERE created_at >= CURRENT_TIMESTAMP - make_interval(days => $1) GROUP BY feature ORDER BY feature`, [days]).catch(() => []);
  const last = await db.get(`SELECT feature, error_code, error_message, created_at FROM ai_usage_log WHERE NOT ok ORDER BY id DESC LIMIT 1`).catch(() => null);
  return { days, features: rows, last_error: last || null };
}

module.exports = { FEATURES, AiError, enabled, setEnabled, status, statuses, extractJson, write, ping, usage, record, configured: claude.configured, config: claude.config, explain: claude.explain };
