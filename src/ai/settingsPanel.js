// Settings > AI (Phase 5): the Claude feature switches, the thresholds the features read, and the
// usage log. Only admins reach it (the routes check settings.manage); every change goes to the audit
// log. The API key is never read here beyond "is one set": its value is not returned, shown or logged.
const db = require('../core/db');
const settings = require('../services/settingsService');
const audit = require('../services/auditService');
const aiService = require('./aiService');
const claude = require('./llm/claude');
const documents = require('./automation/documents');
const joinees = require('./automation/joinees');
const forecast = require('./automation/forecast');
const jobs = require('../services/repairs/jobs');

const PROVIDERS = [{ key: 'anthropic', label: 'Anthropic (Claude)' }];   // the only one the AI gateway talks to
const USAGE_DAYS = [7, 30, 90];

// Each threshold: where it is stored (settings group 'ai'), its range, and the function the feature
// itself uses to read it, so the page shows the value actually in use.
const THRESHOLDS = [
  { key: 'idle_days', label: 'Idle inventory', unit: 'days', min: 1, max: 3650, def: joinees.IDLE_DAYS, read: () => joinees.idleDays(),
    hint: 'A device in stock and unassigned for longer than this counts as idle (Joinee Recommendations, redeployment suggestions).' },
  { key: 'warranty_alert_days', label: 'Warranty alert', unit: 'days', min: 1, max: 365, def: 30, read: () => forecast.warrantyDays(),
    hint: 'Warranties ending within this many days are flagged on Warranty & Alerts and in the daily lifecycle alert.' },
  { key: 'extract_confidence_pct', label: 'Extraction confidence threshold', unit: '%', min: documents.LOW_PCT.min, max: documents.LOW_PCT.max,
    def: Math.round(documents.LOW * 100), read: async () => Math.round((await documents.lowThreshold()) * 100),
    hint: 'Values Claude reads with less confidence than this are highlighted for checking (AI Invoice Upload, Green Recycle). Applies to documents read from now on.' },
  { key: 'repair_replace_pct', label: 'Max repair cost before replace', unit: '% of value', min: 10, max: 100, def: jobs.REPLACE_PCT, read: () => jobs.replacePct(),
    hint: 'When a repair would cost more than this share of the device’s value, Repair AI recommends replacing it instead.' }
];

// Which environment variable holds the key: a name only, never the value.
function keyStatus() {
  const source = process.env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : process.env.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN' : null;
  return { set: claude.configured(), source };
}

async function thresholds() {
  return Promise.all(THRESHOLDS.map(async t => ({ key: t.key, label: t.label, unit: t.unit, min: t.min, max: t.max, def: t.def, hint: t.hint, value: await t.read() })));
}

const usageDays = v => (USAGE_DAYS.includes(Number(v)) ? Number(v) : 30);

// Calls per feature (success / failure, tokens, cost) and the last error of each, from ai_usage_log.
// { installed, days, rows, totals, last_error, error }
async function usage(days = 30) {
  const d = usageDays(days);
  try {
    const t = await db.get(`SELECT to_regclass('public.ai_usage_log') IS NOT NULL AS ok`);
    if (!t || !t.ok) return { installed: false, days: d, rows: [], totals: null, last_error: null, error: null };
    const u = await aiService.usage(d);
    const errs = await db.query(`SELECT DISTINCT ON (feature) feature, error_code, error_message, created_at FROM ai_usage_log
      WHERE NOT ok AND created_at >= CURRENT_TIMESTAMP - make_interval(days => $1) ORDER BY feature, id DESC`, [d]);
    const lastErr = new Map(errs.map(e => [e.feature, e]));
    const label = f => (f === 'settings' ? 'Connection test' : aiService.FEATURES[f] ? aiService.FEATURES[f].label : f);
    const rows = u.features.map(r => ({ ...r, label: label(r.feature), input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens), last_error: lastErr.get(r.feature) || null }));
    const sum = k => rows.reduce((s, r) => s + Number(r[k] || 0), 0);
    const totals = rows.length ? { calls: sum('calls'), ok: sum('ok'), failed: sum('failed'), input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), cost_usd: sum('cost_usd') } : null;
    return { installed: true, days: d, rows, totals, last_error: u.last_error ? { ...u.last_error, label: label(u.last_error.feature) } : null, error: null };
  } catch (err) {
    return { installed: true, days: d, rows: [], totals: null, last_error: null, error: 'The usage log could not be read right now.' };
  }
}

// Everything the new Settings > AI cards need.
async function load({ usageDays: days } = {}) {
  const [features, cfg, th, use] = await Promise.all([aiService.statuses(), claude.config(), thresholds(), usage(days)]);
  return {
    key: keyStatus(), providers: PROVIDERS, provider: PROVIDERS[0].key, cfg,
    features: features.map(f => ({ ...f, hint: aiService.FEATURES[f.feature].hint })),
    thresholds: th, usage: use, USAGE_DAYS
  };
}

// One feature on or off. Returns the message for the page; throws a 422 for an unknown feature.
async function setFeature(name, on, user) {
  const f = aiService.FEATURES[name];
  if (!f) throw Object.assign(new Error('Unknown AI feature.'), { status: 422 });
  const was = await aiService.enabled(name);
  if (was === on) return `${f.label} is already ${on ? 'on' : 'off'}.`;
  await aiService.setEnabled(name, on, user ? user.id : null);
  await audit.log(user ? user.id : null, 'AI_FEATURE_SWITCHED', `AI feature "${f.label}" switched ${on ? 'on' : 'off'}.`);
  return on ? `${f.label} switched on.` : `${f.label} switched off: its screens work without the AI (manual entry and the in-house rules).`;
}

// All four thresholds from the form. Nothing is saved unless every value is a whole number in range.
// -> { saved: [..labels], message } or throws a 422 listing the problems.
async function saveThresholds(body, user) {
  const problems = [], next = [];
  for (const t of THRESHOLDS) {
    const raw = String(body[t.key] === undefined ? '' : body[t.key]).trim();
    if (!/^\d{1,4}$/.test(raw)) { problems.push(`${t.label}: enter a whole number from ${t.min} to ${t.max}.`); continue; }
    const n = Number(raw);
    if (n < t.min || n > t.max) { problems.push(`${t.label}: must be from ${t.min} to ${t.max} ${t.unit}.`); continue; }
    next.push({ t, n, was: await t.read() });
  }
  if (problems.length) throw Object.assign(new Error(problems.join(' ')), { status: 422 });
  const changed = next.filter(x => x.n !== x.was);
  if (!changed.length) return { saved: [], message: 'No threshold changed.' };
  for (const x of changed) await settings.set('ai', x.t.key, String(x.n), user ? user.id : null);
  const text = changed.map(x => `${x.t.label} ${x.was} → ${x.n} ${x.t.unit}`).join('; ');
  await audit.log(user ? user.id : null, 'AI_THRESHOLDS_CHANGED', `AI thresholds: ${text}.`);
  return { saved: changed.map(x => x.t.key), message: `Saved: ${text}.` };
}

module.exports = { PROVIDERS, THRESHOLDS, USAGE_DAYS, keyStatus, thresholds, usage, usageDays, load, setFeature, saveThresholds };
