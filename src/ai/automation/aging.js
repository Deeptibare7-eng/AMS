// Asset Aging: age from the purchase date, adjusted by condition. A Poor or Damaged asset "ages"
// faster (its effective age is its age times a factor), a New one slower; remaining life is the
// expected life for its category minus that effective age. From that, a suggested status:
// Active, Needs Repair, Replace Soon or Recycle. Oldest purchases come first.
//
// The condition is the one someone recorded (assets.condition_grade); if none, it is inferred and
// marked so: faulty or under repair = Damaged, else the stock quality grade (Good / Acceptable =
// Fair / Poor / Not deployable = Damaged), else New for under 6 months, else Good.
// Suggestions are never applied on their own: a person sets a condition or moves assets to Green
// Recycle from here.
const db = require('../../core/db');
const settings = require('../../services/settingsService');
const audit = require('../../services/auditService');
const lifecycle = require('../../services/assetLifecycleService');
const repo = require('../../services/repairs/repo');
const { HttpError } = require('../../core/helpers');

const CONDITIONS = ['New', 'Good', 'Fair', 'Poor', 'Damaged'];
const FACTOR = { New: 0.85, Good: 1, Fair: 1.2, Poor: 1.5, Damaged: 1.75 };
const DEFAULT_LIFE = { Laptop: 48, Desktop: 60, 'Thin Client': 72, Monitor: 72, 'Mobile Device': 36, Server: 72, 'VM Server': 72,
  'Network Device': 84, Printer: 60, Accessory: 36, Component: 48, '*': 60 };
const REPLACE_SOON_MONTHS = 6;
// Virtual machines, licences and consumables don't wear out: left out of aging.
const NOT_PHYSICAL = '^(vm|virtual|license|licence|consumable|software)';
const SUGGESTIONS = {
  recycle: { label: 'Recycle', color: 'rose', hint: 'Past its life and in poor shape, or far past its life.' },
  replace_soon: { label: 'Replace Soon', color: 'amber', hint: `Under ${REPLACE_SOON_MONTHS} months of life left.` },
  needs_repair: { label: 'Needs Repair', color: 'orange', hint: 'Damaged but with life left: repair it.' },
  active: { label: 'Active', color: 'emerald', hint: 'Fine for now.' }
};

async function lifeTable() {
  let saved = {};
  try { saved = JSON.parse(await settings.get('ai', 'aging_life', '{}')) || {}; } catch (_) { saved = {}; }
  const out = { ...DEFAULT_LIFE };
  for (const [k, v] of Object.entries(saved)) if (Number(v) >= 6 && Number(v) <= 240) out[k] = Math.round(Number(v));
  return out;
}

async function saveLifeTable(input, user) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    const n = Number(v);
    if (String(k).length <= 100 && n >= 6 && n <= 240) out[k] = Math.round(n);
  }
  await settings.set('ai', 'aging_life', JSON.stringify(out), user ? user.id : null);
  await audit.log(user ? user.id : null, 'AI_AGING_RULES', `Asset Aging expected life updated: ${Object.entries(out).map(([k, v]) => `${k} ${v} months`).join(', ')}.`);
}

// assets.quality_grade and assets.stock_site come from database/laptop_insights.sql, which not
// every database has: without them the condition falls back to repairs and age, and the site to
// the location.
let optional = null;
async function optionalColumns() {
  if (optional) return optional;
  const cols = (await db.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'assets' AND column_name IN ('quality_grade', 'stock_site')`)).map(r => r.column_name);
  optional = { quality: cols.includes('quality_grade') ? 'a.quality_grade' : 'NULL::varchar', site: cols.includes('stock_site') ? 'a.stock_site' : 'NULL::varchar' };
  return optional;
}

// The SQL for every active asset with its age, condition, remaining life and suggestion.
async function baseSql(params) {
  const life = await lifeTable();
  const rep = await repo.agingJoin();
  const opt = await optionalColumns();
  const p = v => { params.push(v); return `$${params.length}`; };
  const lifeCase = `CASE ${Object.entries(life).filter(([k]) => k !== '*').map(([k, v]) => `WHEN lower(c.name) = ${p(k.toLowerCase())} THEN ${Number(v)}`).join(' ')} ELSE ${Number(life['*'])} END`;
  const factorCase = `CASE cond WHEN 'New' THEN ${FACTOR.New} WHEN 'Good' THEN ${FACTOR.Good} WHEN 'Fair' THEN ${FACTOR.Fair} WHEN 'Poor' THEN ${FACTOR.Poor} ELSE ${FACTOR.Damaged} END`;
  return `WITH b AS (
      SELECT a.id, a.asset_tag, a.name, a.model_number, a.serial_number, a.status, a.assigned_to, a.condition_grade, ${opt.quality} AS quality_grade,
        TO_CHAR(a.purchase_date, 'YYYY-MM-DD') AS purchase_date, TO_CHAR(a.warranty_expiry, 'YYYY-MM-DD') AS warranty_expiry,
        c.name AS category, l.name AS location_name, ${opt.site} AS site, sl.name AS label, u.name AS assigned_name, ${rep.select},
        ROUND(((CURRENT_DATE - a.purchase_date) / 30.4375)::numeric, 1)::float AS age_m, ${lifeCase} AS life_m
      FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id LEFT JOIN locations l ON l.id = a.location_id
      LEFT JOIN status_labels sl ON sl.id = a.status_label_id LEFT JOIN users u ON u.id = a.assigned_to ${rep.join}
      WHERE a.deleted_at IS NULL AND a.status <> 'archived' AND a.purchase_date IS NOT NULL
        AND lower(COALESCE(c.name, '')) !~ '${NOT_PHYSICAL}'
    ), c1 AS (
      SELECT b.*, b.condition_grade IS NULL AS inferred,
        COALESCE(b.condition_grade, CASE
          WHEN b.repair_status IN ('faulty', 'under_repair') OR b.label IN ('Damaged', 'Broken', 'Faulty', 'In Repair') THEN 'Damaged'
          WHEN b.quality_grade = 'Not deployable' THEN 'Damaged' WHEN b.quality_grade = 'Poor' THEN 'Poor'
          WHEN b.quality_grade = 'Acceptable' THEN 'Fair' WHEN b.quality_grade = 'Good' THEN 'Good'
          WHEN b.age_m < 6 THEN 'New' ELSE 'Good' END) AS cond
      FROM b
    ), c2 AS (
      SELECT c1.*, ROUND((age_m * ${factorCase})::numeric, 1)::float AS eff_m, ROUND((life_m - age_m * ${factorCase})::numeric, 1)::float AS remaining_m FROM c1
    )
    SELECT c2.*, CASE
        WHEN remaining_m <= 0 AND cond IN ('Poor', 'Damaged') THEN 'recycle'
        WHEN eff_m >= life_m * 1.25 THEN 'recycle'
        WHEN cond = 'Damaged' THEN 'needs_repair'
        WHEN remaining_m <= ${REPLACE_SOON_MONTHS} THEN 'replace_soon'
        ELSE 'active' END AS suggestion
    FROM c2`;
}

const yrs = m => { const y = m / 12; return y >= 1 ? `${Math.round(y * 10) / 10} yr` : `${Math.round(m)} mo`; };
function reason(r) {
  const parts = [`${yrs(r.age_m)} old; ${r.category || 'this type'} lasts about ${yrs(r.life_m)}`];
  if (r.cond !== 'Good') parts.push(`${r.cond}${r.inferred ? ' (inferred)' : ''}: ages ${FACTOR[r.cond]}× as fast`);
  parts.push(r.remaining_m > 0 ? `${yrs(r.remaining_m)} left` : `${yrs(-r.remaining_m)} past its life`);
  if (r.assigned_name) parts.push(`with ${r.assigned_name}`);
  return parts.join(' · ');
}

const SORTS = { oldest: 'purchase_date ASC, id ASC', newest: 'purchase_date DESC, id DESC', remaining: 'remaining_m ASC, purchase_date ASC', tag: 'asset_tag ASC' };

// filters: { suggestion, condition, category, site, q, sort, page }
async function list(filters = {}, perPage = 50) {
  const params = [];
  const sql = await baseSql(params);
  const where = ['TRUE'];
  const p = v => { params.push(v); return `$${params.length}`; };
  if (SUGGESTIONS[filters.suggestion]) where.push(`suggestion = ${p(filters.suggestion)}`);
  if (CONDITIONS.includes(filters.condition)) where.push(`cond = ${p(filters.condition)}`);
  if (filters.category) where.push(`category = ${p(String(filters.category))}`);
  if (filters.site) where.push(`(site = ${p(String(filters.site))} OR location_name = $${params.length})`);
  if (filters.q) where.push(`(asset_tag ILIKE ${p('%' + String(filters.q).trim() + '%')} OR serial_number ILIKE $${params.length} OR name ILIKE $${params.length} OR model_number ILIKE $${params.length})`);
  const page = Math.max(1, Number(filters.page) || 1);
  const order = SORTS[filters.sort] || SORTS.oldest;
  const [rows, totals] = await Promise.all([
    db.query(`SELECT * FROM (${sql}) x WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`, params),
    db.get(`SELECT COUNT(*)::int AS n FROM (${sql}) x WHERE ${where.join(' AND ')}`, params)
  ]);
  return { rows: rows.map(r => ({ ...r, reason: reason(r) })), total: totals.n, page, pages: Math.max(1, Math.ceil(totals.n / perPage)) };
}

// Counts for the chips and the dashboard (cached for a minute: 26k assets take ~0.5 s).
let cached = { at: 0, value: null };
function invalidate() { cached = { at: 0, value: null }; }
async function summary() {
  if (cached.value && Date.now() - cached.at < 60000) return cached.value;
  cached = { at: Date.now(), value: await computeSummary() };
  return cached.value;
}
async function computeSummary() {
  const params = [];
  const sql = await baseSql(params);
  const [bySug, byCond, byAge, cats] = await Promise.all([
    db.query(`SELECT suggestion AS k, COUNT(*)::int AS n FROM (${sql}) x GROUP BY 1`, params),
    db.query(`SELECT cond AS k, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE inferred)::int AS inferred FROM (${sql}) x GROUP BY 1`, params),
    db.query(`SELECT CASE WHEN age_m < 12 THEN '0-1' WHEN age_m < 24 THEN '1-2' WHEN age_m < 36 THEN '2-3' WHEN age_m < 48 THEN '3-4' WHEN age_m < 60 THEN '4-5' ELSE '5+' END AS k,
      COUNT(*)::int AS n FROM (${sql}) x GROUP BY 1`, params),
    db.query(`SELECT category AS k, COUNT(*)::int AS n FROM (${sql}) x GROUP BY 1 ORDER BY 2 DESC`, params)
  ]);
  const obj = rows => Object.fromEntries(rows.map(r => [r.k || 'Uncategorised', r.n]));
  return { suggestion: obj(bySug), condition: obj(byCond), inferred: byCond.reduce((s, r) => s + r.inferred, 0), age: obj(byAge), categories: cats.map(c => c.k).filter(Boolean),
    noDate: (await db.get(`SELECT COUNT(*)::int AS n FROM assets WHERE deleted_at IS NULL AND status <> 'archived' AND purchase_date IS NULL`)).n };
}

// Ids for a bulk action on the current filter (e.g. "all Recycle suggestions"), oldest first.
async function ids(filters = {}, limit = 5000) {
  const params = [];
  const sql = await baseSql(params);
  const where = ['TRUE'];
  if (SUGGESTIONS[filters.suggestion]) { params.push(filters.suggestion); where.push(`suggestion = $${params.length}`); }
  if (filters.category) { params.push(String(filters.category)); where.push(`category = $${params.length}`); }
  return (await db.query(`SELECT id FROM (${sql}) x WHERE ${where.join(' AND ')} ORDER BY purchase_date ASC, id LIMIT ${Number(limit)}`, params)).map(r => r.id);
}

// A person records the condition of one or more assets.
async function setCondition(assetIds, condition, user) {
  const list = [...new Set((assetIds || []).map(Number).filter(Boolean))].slice(0, 5000);
  if (!list.length) throw new HttpError('Select at least one asset.', 422);
  if (!CONDITIONS.includes(condition)) throw new HttpError(`Condition must be ${CONDITIONS.join(', ')}.`, 422);
  const changed = await db.query(`UPDATE assets SET condition_grade = $1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ANY($2::int[]) AND deleted_at IS NULL AND condition_grade IS DISTINCT FROM $1 RETURNING id, asset_tag`, [condition, list]);
  invalidate();
  for (const a of changed) await lifecycle.record({ asset_id: a.id, event_type: 'condition_grade', title: `Condition: ${condition}`, detail: 'Recorded on Asset Aging', actor: user });
  if (changed.length) await audit.log(user ? user.id : null, 'ASSET_CONDITION_GRADE', `Condition set to ${condition} for ${changed.length} asset(s): ${changed.slice(0, 50).map(a => a.asset_tag).join(', ')}${changed.length > 50 ? ' ...' : ''}`);
  return changed.length;
}

// End of life for alerts: assets whose suggestion is Recycle or Replace Soon.
async function endOfLife(limit = 20) {
  const params = [];
  const sql = await baseSql(params);
  const [counts, top] = await Promise.all([
    db.query(`SELECT suggestion AS k, COUNT(*)::int AS n FROM (${sql}) x WHERE suggestion IN ('recycle', 'replace_soon') GROUP BY 1`, params),
    db.query(`SELECT * FROM (${sql}) x WHERE suggestion IN ('recycle', 'replace_soon') ORDER BY purchase_date ASC LIMIT ${Number(limit)}`, params)
  ]);
  const c = Object.fromEntries(counts.map(r => [r.k, r.n]));
  return { recycle: c.recycle || 0, replace_soon: c.replace_soon || 0, top: top.map(r => ({ ...r, reason: reason(r) })) };
}

// baseSql is shared with the Phase 4 lifecycle forecast (ai/automation/forecast.js).
module.exports = { baseSql, invalidate, NOT_PHYSICAL, CONDITIONS, FACTOR, DEFAULT_LIFE, SUGGESTIONS, REPLACE_SOON_MONTHS, lifeTable, saveLifeTable, list, summary, ids, setCondition, endOfLife, reason };
