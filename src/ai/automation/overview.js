// The AI dashboard (totals, by status, by condition, by age, recycled), the daily alerts for
// warranty expiry and end of life, and the optional Claude briefing of those numbers.
const db = require('../../core/db');
const settings = require('../../services/settingsService');
const notifications = require('../../services/notificationService');
const audit = require('../../services/auditService');
const claude = require('../llm/claude');
const aiService = require('../aiService');
const aging = require('./aging');

const GREEN = 'Retired - Green Recycled';

async function warranty(days = 30, limit = 10) {
  const [count, rows] = await Promise.all([
    db.get(`SELECT COUNT(*) FILTER (WHERE warranty_expiry BETWEEN CURRENT_DATE AND CURRENT_DATE + $1::int)::int AS soon,
        COUNT(*) FILTER (WHERE warranty_expiry BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE - 1)::int AS lapsed
      FROM assets WHERE deleted_at IS NULL AND status <> 'archived'`, [days]),
    db.query(`SELECT a.id, a.asset_tag, a.name, a.model_number, TO_CHAR(a.warranty_expiry, 'YYYY-MM-DD') AS warranty_expiry, u.name AS assigned_name,
        (a.warranty_expiry - CURRENT_DATE)::int AS days_left
      FROM assets a LEFT JOIN users u ON u.id = a.assigned_to
      WHERE a.deleted_at IS NULL AND a.status <> 'archived' AND a.warranty_expiry BETWEEN CURRENT_DATE AND CURRENT_DATE + $1::int
      ORDER BY a.warranty_expiry, a.id LIMIT $2`, [days, limit])
  ]);
  return { soon: count.soon, lapsed: count.lapsed, rows };
}

async function dashboard() {
  const [totals, byStatus, recycled, ai, ag, w, eol] = await Promise.all([
    db.get(`SELECT COUNT(*)::int AS all_assets, COUNT(*) FILTER (WHERE status <> 'archived')::int AS active,
        COUNT(*) FILTER (WHERE status = 'assigned' OR assigned_to IS NOT NULL)::int AS deployed,
        COUNT(*) FILTER (WHERE status = 'available')::int AS in_stock
      FROM assets WHERE deleted_at IS NULL`),
    db.query(`SELECT COALESCE(sl.name, initcap(a.status), 'Unknown') AS k, COUNT(*)::int AS n FROM assets a LEFT JOIN status_labels sl ON sl.id = a.status_label_id
      WHERE a.deleted_at IS NULL GROUP BY 1 ORDER BY 2 DESC`),
    db.get(`SELECT COUNT(*)::int AS n,
        COUNT(*) FILTER (WHERE (a.custom_fields_data->>'Recycle Date') >= TO_CHAR(date_trunc('month', CURRENT_DATE), 'YYYY-MM-DD'))::int AS this_month,
        COUNT(*) FILTER (WHERE (a.custom_fields_data->>'Recycle Date') >= TO_CHAR(date_trunc('year', CURRENT_DATE), 'YYYY-MM-DD'))::int AS this_year
      FROM assets a JOIN status_labels sl ON sl.id = a.status_label_id WHERE a.deleted_at IS NULL AND sl.name = $1`, [GREEN]),
    db.get(`SELECT COUNT(*)::int AS docs, COUNT(*) FILTER (WHERE status = 'saved')::int AS saved,
        COUNT(*) FILTER (WHERE status = 'ready')::int AS waiting,
        COALESCE(SUM(jsonb_array_length(COALESCE(result->'asset_ids', '[]'::jsonb))) FILTER (WHERE kind = 'invoice'), 0)::int AS assets_created,
        COALESCE(SUM(jsonb_array_length(COALESCE(result->'asset_ids', '[]'::jsonb))) FILTER (WHERE kind = 'recycle'), 0)::int AS assets_recycled
      FROM ai_doc_extractions WHERE created_at >= CURRENT_DATE - 30`).catch(() => ({ docs: 0, saved: 0, waiting: 0, assets_created: 0, assets_recycled: 0 })),
    aging.summary(), warranty(30, 8), aging.endOfLife(8)
  ]);
  const insights = await aiService.status('insights');
  return { totals, byStatus, recycled, ai, aging: ag, warranty: w, eol, claude: claude.configured(), briefingReady: insights.ready, briefingReason: insights.reason };
}

// ---------------- daily alerts ----------------
async function recipients() {
  return db.query(`SELECT DISTINCT u.id, u.name FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
    WHERE u.deleted_at IS NULL AND u.status = 'active'
      AND (u.role IN ('super_admin', 'it_admin', 'asset_manager') OR r.name IN ('super_admin', 'it_admin', 'asset_manager'))`);
}

// One in-app notice per day when something needs attention: warranties ending within 30 days and
// assets at end of life (Recycle / Replace Soon on Asset Aging).
async function runAlerts(ctx = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const last = await settings.get('ai', 'alerts_last_run', '');
  if (last === today && !ctx.force) return { skipped: 'already sent today' };
  const days = await require('./forecast').warrantyDays();   // ai.warranty_alert_days (30 unless changed)
  const [w, eol] = await Promise.all([warranty(days, 5), aging.endOfLife(5)]);
  const lines = [];
  if (w.soon) lines.push(`${w.soon} warranty(s) end in the next ${days} days${w.rows.length ? ` (first: ${w.rows.map(r => `${r.asset_tag} on ${r.warranty_expiry}`).join(', ')})` : ''}.`);
  if (w.lapsed) lines.push(`${w.lapsed} warranty(s) ended in the last 30 days.`);
  if (eol.recycle) lines.push(`${eol.recycle} asset(s) are past their life: suggested for Green Recycle (oldest: ${eol.top.filter(r => r.suggestion === 'recycle').slice(0, 3).map(r => `${r.asset_tag}, bought ${r.purchase_date}`).join('; ')}).`);
  if (eol.replace_soon) lines.push(`${eol.replace_soon} asset(s) reach end of life within ${aging.REPLACE_SOON_MONTHS} months: plan replacements.`);
  await settings.set('ai', 'alerts_last_run', today);
  if (!lines.length) return { sent: 0 };
  const people = await recipients();
  const message = lines.join('\n') + '\nOpen Asset Aging and the AI Dashboard for the full lists.';
  for (const p of people) await notifications.send(p.id, 'ai_lifecycle_alert', `Asset alerts: ${[w.soon && `${w.soon} warranties ending`, eol.recycle && `${eol.recycle} at end of life`].filter(Boolean).join(', ') || 'lifecycle'}`, message);
  await audit.log(null, 'AI_LIFECYCLE_ALERTS', `Daily asset alerts sent to ${people.length} people: ${lines.join(' ')}`.slice(0, 2000));
  return { sent: people.length, lines };
}

// ---------------- Claude briefing ----------------
async function briefing(user, { refresh = false } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  if (!refresh) {
    try { const c = JSON.parse(await settings.get('ai', 'briefing', '{}')); if (c.date === today && c.text) return c; } catch (_) { /* none yet */ }
  }
  const d = await dashboard();
  const facts = {
    active_assets: d.totals.active, deployed: d.totals.deployed, in_stock: d.totals.in_stock, by_status: d.byStatus.slice(0, 12),
    by_condition: d.aging.condition, condition_inferred_for: d.aging.inferred, by_age_years: d.aging.age, suggestions: d.aging.suggestion,
    oldest_end_of_life: d.eol.top.slice(0, 5).map(r => ({ tag: r.asset_tag, model: r.model_number || r.name, bought: r.purchase_date, condition: r.cond, suggestion: r.suggestion })),
    warranties_ending_30_days: d.warranty.soon, warranties_ended_last_30_days: d.warranty.lapsed,
    green_recycled_total: d.recycled.n, green_recycled_this_year: d.recycled.this_year
  };
  const r = await aiService.write('insights', {
    system: 'You are an IT asset manager\'s analyst. Write a short briefing for the IT team from the numbers given: 4 to 6 bullet points, each one line, most urgent first, with concrete numbers and a recommended action. Plain text bullets starting with "- ". No headings, no preamble. Use only the numbers given.',
    prompt: `Today is ${today}. Fleet numbers:\n${JSON.stringify(facts)}`, maxTokens: 2000, effort: 'low'
  }, { userId: user ? user.id : null });
  const out = { date: today, text: r.text, model: r.model, by: user ? user.name : null };
  await settings.set('ai', 'briefing', JSON.stringify(out));
  await audit.log(user ? user.id : null, 'AI_BRIEFING', `Dashboard briefing written by ${r.model}.`);
  return out;
}

module.exports = { dashboard, warranty, runAlerts, briefing, recipients };
