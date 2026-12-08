// Every read of asset_conditions / asset_condition_events lives in src/services/repairs/ (a test
// enforces it). Other features ask through these functions.
const db = require('../../core/db');

const HELD = ['faulty', 'under_repair', 'repaired'];          // never for new joinees; others with a warning
const BLOCKED = [...HELD, 'scrapped'];

let ready = null;
async function installed() {
  if (ready) return true;
  const r = await db.get(`SELECT to_regclass('public.asset_conditions') IS NOT NULL AS ok`);
  ready = !!(r && r.ok);
  return ready;
}
installed.reset = () => { ready = null; };

// The condition shown for an asset: its row, else what its stock status says (Damaged = faulty,
// In Repair = under repair), else available. SQL for an assets row aliased `a`, joined to `ac`.
const CONDITION_SQL = `COALESCE(ac.status, CASE a.status WHEN 'damaged' THEN 'faulty' WHEN 'repair' THEN 'under_repair' ELSE 'available' END)`;

// Health inputs per asset: repairs and faults (recorded here, plus Maintenance repair records),
// faults in the last 12 months, last fault and repair dates. (No refresh-risk input.)
async function healthSql() {
  return {
    select: `${CONDITION_SQL} AS condition, ac.fault_category, ac.since AS condition_since, ac.advice,
      COALESCE(ac.repairs, 0) + COALESCE(mx.done, 0) AS repairs, COALESCE(ac.faults, 0) + COALESCE(mx.total, 0) AS faults,
      COALESCE(fx.n12, 0) + COALESCE(mx.n12, 0) AS faults12,
      TO_CHAR(GREATEST(ac.last_fault_at, mx.last_at), 'YYYY-MM-DD') AS last_fault_at,
      TO_CHAR(GREATEST(ac.last_repair_at, mx.last_done), 'YYYY-MM-DD') AS last_repair_at,
      TO_CHAR(a.purchase_date, 'YYYY-MM-DD') AS purchase_date, NULL::float AS risk`,
    join: `LEFT JOIN asset_conditions ac ON ac.asset_id = a.id
      LEFT JOIN (SELECT asset_id, COUNT(*)::int AS n12 FROM asset_condition_events WHERE to_status = 'faulty' AND created_at >= CURRENT_DATE - 365 GROUP BY 1) fx ON fx.asset_id = a.id
      LEFT JOIN (SELECT asset_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE COALESCE(start_date, created_at::date) >= CURRENT_DATE - 365)::int AS n12,
          COUNT(*) FILTER (WHERE completion_date IS NOT NULL)::int AS done, MAX(COALESCE(start_date, created_at::date))::timestamp AS last_at,
          MAX(completion_date)::timestamp AS last_done
        FROM asset_maintenance WHERE deleted_at IS NULL AND COALESCE(maintenance_type, 'repair') ILIKE 'repair%' GROUP BY 1) mx ON mx.asset_id = a.id`
  };
}

// For New Joinees (laptopPool): the health inputs, and only laptops whose condition is available
// (faulty, under repair, repaired and scrapped ones are left out). While not installed: just age.
async function forJoinees() {
  if (await installed()) {
    const h = await healthSql();
    return { select: h.select, join: h.join, where: `AND ${CONDITION_SQL} = 'available'` };
  }
  return { select: `TO_CHAR(a.purchase_date, 'YYYY-MM-DD') AS purchase_date, NULL::float AS risk`, join: '', where: '' };
}

// Laptops held by New Joinees drafts (not yet approved): spoken for.
async function joineeDrafts() {
  return new Set((await db.query(`SELECT draft_laptop_asset_id AS id FROM new_joinees
    WHERE allocation_status IN ('draft', 'approving') AND draft_laptop_asset_id IS NOT NULL`).catch(() => [])).map(r => r.id));
}

// New joinees for the stock forecast: those joining in the next `days` without a drafted laptop, and
// how many joined per office over the last 12 weeks (their usual rate).
async function joineeDemand(days) {
  const [waiting, recent] = await Promise.all([
    db.query(`SELECT l.name AS location_name, COUNT(*)::int AS n, MIN(nj.date_of_joining) AS first FROM new_joinees nj LEFT JOIN locations l ON l.id = nj.location_id
      WHERE nj.allocation_status IN ('pending', 'draft') AND nj.draft_laptop_asset_id IS NULL
        AND nj.date_of_joining BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE + $1::int GROUP BY 1`, [days]).catch(() => []),
    db.query(`SELECT l.name AS location_name, COUNT(*)::int AS n FROM new_joinees nj LEFT JOIN locations l ON l.id = nj.location_id
      WHERE nj.date_of_joining BETWEEN CURRENT_DATE - 84 AND CURRENT_DATE - 1 GROUP BY 1`).catch(() => [])]);
  return { waiting, recent };
}

// For Asset Aging: each asset's repair condition (faulty, under_repair, ...) as repair_status, or NULL.
async function agingJoin() {
  if (!(await installed())) return { select: 'NULL::text AS repair_status', join: '' };
  return { select: 'ac.status AS repair_status', join: 'LEFT JOIN asset_conditions ac ON ac.asset_id = a.id' };
}

// For New Joinees / Asset Planning: assets that are faulty, under repair, repaired or scrapped.
async function heldIds() {
  if (!(await installed())) return new Set();
  return new Set((await db.query(`SELECT asset_id AS id FROM asset_conditions WHERE status = ANY($1::text[])`, [BLOCKED])).map(r => r.id));
}

// The condition of one asset inside a transaction (null without a row).
async function conditionOf(t, assetId) {
  if (!(await installed())) return null;
  const r = await t.get('SELECT status FROM asset_conditions WHERE asset_id = $1', [assetId]);
  return r ? r.status : null;
}

async function events(assetId) {
  return db.query(`SELECT e.*, u.name AS by_name, l.name AS location_name FROM asset_condition_events e
    LEFT JOIN users u ON u.id = e.updated_by LEFT JOIN locations l ON l.id = e.location_id WHERE e.asset_id = $1 ORDER BY e.created_at DESC, e.id DESC`, [assetId]);
}

// For the asset timeline.
async function timeline(assetId) {
  if (!(await installed())) return [];
  return db.query(`SELECT e.created_at, e.from_status, e.to_status, e.remarks, e.fault_category, e.repair_cost, e.vendor, e.site, COALESCE(u.name, 'System') AS actor
    FROM asset_condition_events e LEFT JOIN users u ON u.id = e.updated_by WHERE e.asset_id = $1`, [assetId]);
}

// When fault tracking began (ISO string, or null): Faulty & Repairs installed, or the first fault or
// repair on record if earlier. The fault model counts time from here.
async function trackingSince() {
  if (!(await installed())) return null;
  const r = await db.get(`SELECT LEAST((SELECT MIN(applied_at) FROM migrations WHERE migration = 'repairs.sql'),
      (SELECT MIN(created_at) FROM asset_condition_events),
      (SELECT MIN(COALESCE(start_date, created_at::date))::timestamp FROM asset_maintenance WHERE COALESCE(maintenance_type, 'repair') ILIKE 'repair%')) AS since`)
    .catch(() => null);
  return r && r.since ? new Date(r.since).toISOString() : null;
}

// Tags people chose or corrected, to train the fault tagger.
async function learnedTags() {
  if (!(await installed())) return [];
  return db.query(`SELECT remarks, fault_category AS category FROM asset_condition_events
    WHERE tag_source = 'user' AND to_status = 'faulty' AND remarks IS NOT NULL AND fault_category IS NOT NULL ORDER BY id DESC LIMIT 2000`);
}

// Median repair cost per fault type (3+ repairs with a cost), for the repair-or-scrap advice.
async function repairCosts() {
  if (!(await installed())) return {};
  const rows = await db.query(`SELECT f.fault_category AS cat, percentile_cont(0.5) WITHIN GROUP (ORDER BY e.repair_cost) AS median, COUNT(*)::int AS n
    FROM asset_condition_events e
    JOIN LATERAL (SELECT fault_category FROM asset_condition_events x WHERE x.asset_id = e.asset_id AND x.to_status = 'faulty' AND x.created_at <= e.created_at
      ORDER BY x.created_at DESC LIMIT 1) f ON TRUE
   WHERE e.to_status = 'repaired' AND e.repair_cost > 0 AND f.fault_category IS NOT NULL GROUP BY 1`);
  return Object.fromEntries(rows.filter(r => r.n >= 3).map(r => [r.cat, Number(r.median)]));
}

// History rows for the export: [{ created_at, asset_tag, ..., to_status, remarks, ... }].
async function history({ since = null, assetIds = null } = {}) {
  const params = [];
  const where = ['TRUE'];
  if (since) { params.push(since); where.push(`e.created_at >= $${params.length}::date`); }
  if (assetIds) { params.push(assetIds); where.push(`e.asset_id = ANY($${params.length}::int[])`); }
  return db.query(`SELECT e.created_at, a.asset_tag, a.serial_number, a.model_number, c.name AS category, e.site, l.name AS location_name, e.from_status, e.to_status,
      e.fault_category, e.tag_source, e.remarks, e.repair_cost, e.vendor, e.advice, COALESCE(u.name, 'System') AS updated_by, e.source
    FROM asset_condition_events e JOIN assets a ON a.id = e.asset_id LEFT JOIN asset_categories c ON c.id = a.category_id
    LEFT JOIN locations l ON l.id = e.location_id LEFT JOIN users u ON u.id = e.updated_by
   WHERE ${where.join(' AND ')} ORDER BY e.created_at DESC, e.id DESC LIMIT 20000`, params);
}

// Faults in the last 12 months with the asset's model, vendor and site, for the insights widget.
async function recentFaults() {
  if (!(await installed())) return [];
  return db.query(`SELECT e.asset_id, e.fault_category, e.site, a.model_number AS model, s.name AS vendor, e.created_at
    FROM asset_condition_events e JOIN assets a ON a.id = e.asset_id LEFT JOIN suppliers s ON s.id = a.supplier_id
   WHERE e.to_status = 'faulty' AND e.created_at >= CURRENT_DATE - 365`);
}

module.exports = { HELD, BLOCKED, CONDITION_SQL, installed, healthSql, agingJoin, forJoinees, joineeDrafts, joineeDemand, heldIds, conditionOf, events, timeline, trackingSince, learnedTags, repairCosts, history, recentFaults };
