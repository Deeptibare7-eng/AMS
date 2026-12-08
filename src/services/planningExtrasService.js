// Asset Planning extras: shared budgets (overall + per location), monthly plan snapshots with
// comparison, and the scheduled alert for orders that have become urgent or warranties ending.
// Recommendations only: nothing here changes an asset.
const db = require('../core/db');
const settings = require('./settingsService');
const planning = require('./assetPlanningService');
const { HttpError, e } = require('../core/helpers');

const GROUP = 'asset_planning';
const BUDGET_KEY = 'budgets';
const ALERTED_KEY = 'alerted';
const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const n = v => Number(v || 0).toLocaleString('en-IN');
const inr = v => `₹${Math.round(Number(v || 0)).toLocaleString('en-IN')}`;

// ---------------- budgets ----------------
function cleanAmount(v) {
  if (v === '' || v === null || v === undefined) return null;
  const x = Number(v);
  return Number.isFinite(x) && x >= 0 && x < 1e12 ? Math.round(x) : null;
}

async function getBudgets() {
  let raw = null;
  try { raw = JSON.parse(await settings.get(GROUP, BUDGET_KEY, '') || 'null'); } catch (_) { raw = null; }
  const out = { monthly: cleanAmount(raw && raw.monthly), per_city: {} };
  for (const [city, v] of Object.entries((raw && raw.per_city) || {})) {
    const a = cleanAmount(v);
    if (a !== null) out.per_city[String(city).slice(0, 100)] = a;
  }
  return out;
}

async function saveBudgets(input, user) {
  const cfg = await planning.loadConfig();
  const out = { monthly: cleanAmount(input && input.monthly), per_city: {} };
  for (const city of Object.keys(cfg.cities)) {
    const a = cleanAmount(input && input.per_city && input.per_city[city]);
    if (a !== null) out.per_city[city] = a;
  }
  await settings.set(GROUP, BUDGET_KEY, JSON.stringify(out), user ? user.id : null);
  return out;
}

// ---------------- snapshots ----------------
// What is kept per snapshot: the headline figures plus the purchases and positions behind them.
function slim(plan) {
  return {
    period_label: plan.period.label, months: plan.months.map(m => m.label), today: plan.today,
    summary: plan.summary,
    purchases: plan.purchases.filter(b => b.qty).map(b => ({ item: b.item, label: b.label, city: b.city, qty: b.qty, cost: b.cost || 0,
      need_month: b.need_month, order_by: b.order_by, urgent: !!b.urgent })),
    positions: plan.positions.map(p => ({ item: p.item, label: p.label, city: p.city, available: p.available, demand: p.demand, net: p.net, status: p.status })),
    warranty_expiring: (plan.warranty_expiring || []).map(w => ({ city: w.city, category: w.category, within_30: w.within_30, within_90: w.within_90 }))
  };
}

async function takeSnapshot({ user = null, kind = 'manual', label = '' } = {}) {
  const key = monthKey();
  if (kind === 'auto' && await db.get(`SELECT id FROM planning_snapshots WHERE kind = 'auto' AND month_key = $1`, [key])) return null;
  const plan = await planning.getPlan();
  const id = await db.insert(
    `INSERT INTO planning_snapshots (month_key, kind, label, period_label, data, created_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [key, kind, String(label || '').trim().slice(0, 120) || null, plan.period.label, JSON.stringify(slim(plan)), user ? user.id : null]);
  return id;
}

async function listSnapshots() {
  return db.query(
    `SELECT s.id, s.month_key, s.kind, s.label, s.period_label, s.created_at, u.name AS created_by,
            (s.data->'summary'->>'joiners')::int AS joiners, (s.data->'summary'->>'purchase_units')::int AS purchase_units,
            (s.data->'summary'->>'purchase_cost')::numeric AS purchase_cost
       FROM planning_snapshots s LEFT JOIN users u ON u.id = s.created_by
      ORDER BY s.created_at DESC LIMIT 60`);
}

async function loadSnapshot(id) {
  if (id === 'current') return { id: 'current', title: 'Current plan', data: slim(await planning.getPlan()) };
  const row = await db.get(`SELECT id, month_key, kind, label, created_at, data FROM planning_snapshots WHERE id = $1`, [parseInt(id, 10) || 0]);
  if (!row) throw new HttpError('Snapshot not found.', 404);
  const when = new Date(row.created_at).toISOString().slice(0, 10);
  return { id: row.id, title: row.label || `${row.kind === 'auto' ? 'Monthly' : 'Saved'} ${when}`, data: row.data };
}

async function deleteSnapshot(id) {
  const r = await db.run(`DELETE FROM planning_snapshots WHERE id = $1`, [parseInt(id, 10) || 0]);
  if (!r.rowCount) throw new HttpError('Snapshot not found.', 404);
}

const METRICS = [['joiners', 'Projected joiners', false], ['predicted_units', 'Assets needed', false], ['available_units', 'Usable stock', false],
  ['transfer_units', 'Units to transfer', false], ['purchase_units', 'Units to purchase', false], ['urgent_purchases', 'Urgent purchases', false], ['purchase_cost', 'Purchase cost', true]];

// from -> to. Positive delta = the number went up.
async function compare(fromId, toId) {
  const [a, b] = await Promise.all([loadSnapshot(fromId), loadSnapshot(toId)]);
  const sa = a.data.summary || {}, sb = b.data.summary || {};
  const metrics = METRICS.map(([k, label, money]) => ({ key: k, label, money, from: sa[k] || 0, to: sb[k] || 0, delta: (sb[k] || 0) - (sa[k] || 0) }));
  const key = x => `${x.city}|${x.item}`, map = list => new Map((list || []).map(x => [key(x), x]));
  const pa = map(a.data.purchases), pb = map(b.data.purchases), changes = [];
  for (const k of new Set([...pa.keys(), ...pb.keys()])) {
    const x = pa.get(k), y = pb.get(k), qa = x ? x.qty : 0, qb = y ? y.qty : 0;
    const ref = y || x;
    if (qa !== qb || (x && y && x.urgent !== y.urgent)) changes.push({ city: ref.city, label: ref.label, from: qa, to: qb, delta: qb - qa,
      cost_delta: Math.round((y ? y.cost : 0) - (x ? x.cost : 0)), urgent_now: !!(y && y.urgent) });
  }
  changes.sort((p, q) => Math.abs(q.delta) - Math.abs(p.delta));
  return { from: { id: a.id, title: a.title, period: a.data.period_label }, to: { id: b.id, title: b.title, period: b.data.period_label }, metrics, changes };
}

// Monthly job: one automatic snapshot per calendar month.
async function runMonthlySnapshot() {
  const id = await takeSnapshot({ kind: 'auto', label: `Monthly ${monthKey()}` });
  return id ? `Snapshot saved for ${monthKey()}.` : `A snapshot for ${monthKey()} already exists.`;
}

// ---------------- scheduled alerts ----------------
// Orders that should already be placed and usable stock whose warranty ends within 30 days.
// Each item alerts once: its key is remembered until it disappears from the plan.
function alertItems(plan) {
  const items = [];
  for (const b of plan.purchases) {
    if (b.qty && b.urgent) items.push({ key: `buy|${b.city}|${b.item}|${b.order_by}`, kind: 'order', city: b.city,
      text: `Order ${n(b.qty)} x ${b.label} for ${b.city} (order by ${b.order_by}${b.cost ? ', about ' + inr(b.cost) : ''})` });
  }
  for (const w of plan.warranty_expiring || []) {
    if (w.within_30 > 0) items.push({ key: `war|${w.city}|${w.category}|${w.earliest.slice(0, 7)}`, kind: 'warranty', city: w.city,
      text: `${n(w.within_30)} usable ${w.category}(s) in ${w.city} lose warranty within 30 days (first ${w.earliest})` });
  }
  return items;
}

async function runUrgentAlerts(ctx = {}) {
  const digest = require('./alertDigestService');
  const plan = await planning.getPlan();
  const items = alertItems(plan);
  let seen = [];
  try { seen = JSON.parse(await settings.get(GROUP, ALERTED_KEY, '[]') || '[]'); } catch (_) { seen = []; }
  const seenSet = new Set(seen);
  const fresh = ctx.manual ? items : items.filter(i => !seenSet.has(i.key));
  if (!fresh.length) {
    if (!ctx.manual) await settings.set(GROUP, ALERTED_KEY, JSON.stringify(items.map(i => i.key)), null);
    return `Nothing new to report (${items.length} open item(s) already alerted). No message sent.`;
  }
  const c = await digest.getConfig();
  const orders = fresh.filter(i => i.kind === 'order'), warranties = fresh.filter(i => i.kind === 'warranty');
  const sections = [];
  if (orders.length) sections.push({ title: 'Orders to place now', count: orders.length, note: 'Stock will run out before a new order could arrive.',
    columns: ['Action'], rows: orders.map(i => [e(i.text)]), textRows: orders.map(i => i.text) });
  if (warranties.length) sections.push({ title: 'Warranty ending within 30 days', count: warranties.length, note: 'These units stop counting as available stock.',
    columns: ['Stock'], rows: warranties.map(i => [e(i.text)]), textRows: warranties.map(i => i.text) });
  const facts = [['Orders to place', n(orders.length)], ['Warranty groups ending soon', n(warranties.length)]];
  const subject = `IT-HAMS asset planning: ${fresh.length} item(s) need action`;
  const delivery = await digest.deliver({ kind: 'planning_alerts', subject, title: 'Asset planning alerts', facts, sections, recipients: c.recipients, c,
    intro: `Plan for ${plan.period.label}. Open Asset Planning > Alerts & Timeline for details.` });
  if (!ctx.manual) await settings.set(GROUP, ALERTED_KEY, JSON.stringify(items.map(i => i.key)), null);
  return `${fresh.length} new item(s). Delivery: ${delivery}`;
}

module.exports = { getBudgets, saveBudgets, takeSnapshot, listSnapshots, deleteSnapshot, compare, runMonthlySnapshot, runUrgentAlerts, alertItems };
