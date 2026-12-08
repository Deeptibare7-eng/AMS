// Faulty & Repairs: the Asset Management Team and Location SPOCs set an asset's condition, with
// remarks; every change is recorded (who, when, where, why) and the asset's stock status follows in
// the same transaction (Faulty, In Repair, Repaired, In Stock, Scrapped), with a stock-ledger line.
// Faulty, Under Repair and Repaired assets never go to new joinees (New Joinees' laptopPool leaves
// them out) and need a confirmed warning for any other assignment (assetService.checkoutAsset). Each
// change is also written to the asset's lifecycle history (asset_lifecycle_events). The in-house AI (src/ai/repairs/) scores health,
// predicts faults, advises repair or scrap, tags fault remarks and answers plain-English questions.
const db = require('../../core/db');
const settings = require('../settingsService');
const audit = require('../auditService');
const ledger = require('../movementLedgerService');
const stock = require('../stockSiteService');
const notifications = require('../notificationService');
const mail = require('../mailService');
const { HttpError } = require('../../core/helpers');
const health = require('../../ai/repairs/health');
const risk = require('../../ai/repairs/risk');
const faults = require('../../ai/repairs/faults');
const { advise } = require('../../ai/repairs/advice');
const query = require('../../ai/repairs/query');
const repo = require('./repo');
const { inScope, siteOfAsset } = require('./scope');

const DAY = 864e5;
const STATUSES = {
  available: { label: 'Available', color: 'emerald', assetStatus: 'available', stockLabel: 'In Stock', movement: 'repair_cleared', direction: 'in' },
  faulty: { label: 'Faulty', color: 'rose', assetStatus: 'damaged', stockLabel: 'Faulty', movement: 'damaged', direction: 'out' },
  under_repair: { label: 'Under Repair', color: 'orange', assetStatus: 'repair', stockLabel: 'In Repair', movement: 'repair_sent', direction: 'out' },
  repaired: { label: 'Repaired', color: 'teal', assetStatus: 'available', stockLabel: 'Repaired', movement: 'repair_returned', direction: 'in' },
  scrapped: { label: 'Scrapped', color: 'slate', assetStatus: 'archived', stockLabel: 'Scrapped', movement: 'scrapped', direction: 'out' }
};
// Allowed changes. Scrapped is final.
const TRANSITIONS = {
  available: ['faulty', 'scrapped'],
  faulty: ['under_repair', 'repaired', 'available', 'scrapped'],
  under_repair: ['repaired', 'faulty', 'scrapped'],
  repaired: ['available', 'faulty', 'scrapped'],
  scrapped: []
};
// Titles in the asset's lifecycle history.
const LIFECYCLE_TITLES = { available: 'Back in stock (fit for anyone)', faulty: 'Marked faulty', under_repair: 'Sent for repair',
  repaired: 'Repaired', scrapped: 'Scrapped' };
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const years = (date, now = Date.now()) => (date ? Math.max(0, (now - Date.parse(date)) / (365.25 * DAY)) : null);
const inr = n => `₹${Math.round(n).toLocaleString('en-IN')}`;

// ---------------- reading assets with their condition and health ----------------
// where: SQL over a (assets), c (categories), ac (asset_conditions); params pushed by the caller.
async function loadAssets(where = 'TRUE', params = []) {
  const h = await repo.healthSql();
  const rows = await db.query(`SELECT a.id, a.asset_tag, a.name, a.serial_number, a.model_number, a.status, a.assigned_to, a.stock_site, a.location_id,
      a.purchase_cost::float AS purchase_cost, TO_CHAR(a.warranty_expiry, 'YYYY-MM-DD') AS warranty, c.name AS category, l.name AS location_name,
      s.name AS vendor, u.name AS assigned_name, sl.name AS status_label, ${stock.LAPTOP_COLUMNS}, ${h.select}
    FROM assets a JOIN asset_categories c ON c.id = a.category_id LEFT JOIN locations l ON l.id = a.location_id
    LEFT JOIN suppliers s ON s.id = a.supplier_id LEFT JOIN users u ON u.id = a.assigned_to LEFT JOIN status_labels sl ON sl.id = a.status_label_id
    ${h.join}
   WHERE a.deleted_at IS NULL AND ${where}`, params);
  const now = new Date();
  return rows.map(r => ({ ...r, site: siteOfAsset(r), laptop: /^laptops?$/i.test(r.category || ''), age: years(r.purchase_date),
    health: health.score(r, now) }));
}

let fitCache = { at: 0, value: null };
// The fault-rate model over every laptop, counting time since fault tracking began (cached 10 minutes).
async function fleetFit(laptops = null) {
  if (fitCache.value && Date.now() - fitCache.at < 10 * 60 * 1000) return fitCache.value;
  const list = laptops || await loadAssets(`c.name ~* '^laptops?$'`);
  const since = await repo.trackingSince();
  const value = risk.fit(list.map(a => ({ model: a.model_number, years: a.age || 1, faults: a.faults })),
    { observedYears: since ? years(since) : Infinity });
  fitCache = { at: Date.now(), value };
  return value;
}
const withRisk = (a, fitted) => ({ ...a, fault: risk.chance({ model: a.model_number, years: a.age || 1, faults: a.faults }, fitted) });

let tagger = { at: 0 };
async function tagRemarks(remarks) {
  if (!tagger.at || Date.now() - tagger.at > 10 * 60 * 1000) { faults.train(await repo.learnedTags()); tagger = { at: Date.now() }; }
  return faults.tag(remarks);
}

function adviceFor(a, category, costs) {
  const left = a.warranty ? (Date.parse(a.warranty) - Date.now()) / (30.44 * DAY) : 0;
  return advise({ category, years: a.age, warrantyLeftMonths: left, repairs: a.repairs, health: a.health, purchaseCost: a.purchase_cost }, costs);
}

// ---------------- changing the condition ----------------
async function loadOne(assetId) {
  const id = parseInt(assetId, 10);
  if (!(id > 0)) return null;
  const [a] = await loadAssets('a.id = $1', [id]);
  return a || null;
}

// The Asset Management Team: admins and asset managers.
async function team() {
  return db.query(`SELECT DISTINCT u.id, u.email FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
    WHERE u.deleted_at IS NULL AND (u.role IN ('super_admin', 'it_admin', 'asset_manager') OR r.name IN ('super_admin', 'it_admin', 'asset_manager'))`);
}
async function tellTeam(type, subject, message) {
  const people = await team();
  for (const p of people) await notifications.send(p.id, type, subject.slice(0, 250), message);
  const to = [...new Set(people.map(p => String(p.email || '').toLowerCase()).filter(mail.isDeliverable))];
  if (to.length) await mail.send({ type, to: to[0], cc: to.slice(1), subject, text: message, relatedType: 'repair' });
  return people.length;
}

// input: { status, remarks, fault_category (optional: a person's tag), repair_cost, vendor }.
// opts.fromJob: the change comes from a repair job (services/repairs/jobs), which owns the condition while open.
async function setStatus(scope, assetId, input, actor, opts = {}) {
  if (!(await repo.installed())) throw new HttpError('Faulty & Repairs is not installed yet (database/repairs.sql).', 503);
  const to = String(input.status || '');
  if (!STATUSES[to]) throw new HttpError('Choose a condition: Available, Faulty, Under Repair, Repaired or Scrapped.', 422);
  const a = await loadOne(assetId);
  if (!a || !inScope(scope.view, a.site)) throw new HttpError('Asset not found.', 404);
  if (!inScope(scope.act, a.site)) throw new HttpError('Only the Asset Management Team or the location SPOC can change this asset.', 403);
  if (a.assigned_to) throw new HttpError(`${a.asset_tag} is checked out to ${a.assigned_name || 'someone'}: check it in first (choose the condition Damaged or Needs repair there, and it is marked here too).`, 409);
  const from = a.condition;
  if (from === to) throw new HttpError(`${a.asset_tag} is already ${STATUSES[to].label}.`, 409);
  if (!opts.fromJob) {
    const job = await require('./jobs').openFor(a.id);
    if (job) throw new HttpError(`${a.asset_tag} has an open repair job (#${job.id}, ${job.stage_label}): move it on from the repair job instead.`, 409);
  }
  if (!TRANSITIONS[from].includes(to)) throw new HttpError(`${STATUSES[from].label} can't go to ${STATUSES[to].label}${from === 'scrapped' ? ': scrapped is final' : ''}.`, 409);
  const remarks = clean(input.remarks, 1000);
  // The issue from the dropdown (or typed under Others): enough on its own to report a fault.
  const issue = ['faulty', 'under_repair'].includes(to) ? await require('./issues').resolve(input, actor) : null;
  if (to === 'faulty' && !remarks && !issue) throw new HttpError('Describe the fault: pick the issue from the list, or write it in the remarks (the AI tags it: battery, screen, keyboard, software or other).', 422);
  const chosen = ['faulty', 'under_repair'].includes(to) && faults.CATEGORIES[input.fault_category] ? input.fault_category
    : issue && issue.fault_category && issue.fault_category !== 'other' ? issue.fault_category : null;
  let tag = null, category = a.fault_category || null, tagSource = null;
  const described = [issue && issue.name, remarks].filter(Boolean).join(': ');
  // The AI tags the fault when it is reported, or on the way to repair if it has no type yet: a remark
  // about the repair itself ("sent to Dell") never replaces the fault.
  if (chosen) { category = chosen; tagSource = 'user'; } else if (described && (to === 'faulty' || (to === 'under_repair' && !category))) {
    tag = await tagRemarks(described);
    category = tag.category;
    tagSource = 'ai';
  }
  const cost = to === 'repaired' && input.repair_cost !== '' && input.repair_cost != null && Number(input.repair_cost) >= 0 ? Math.min(1e9, Number(input.repair_cost)) : null;
  const vendor = ['under_repair', 'repaired'].includes(to) ? clean(input.vendor, 150) || null : null;
  const advice = to === 'faulty' ? adviceFor(a, category, await repo.repairCosts()) : null;
  const S = STATUSES[to];
  await db.tx(async t => {
    const cur = await t.get('SELECT assigned_to, status FROM assets WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [a.id]);
    if (!cur) throw new HttpError('Asset not found.', 404);
    if (cur.assigned_to) throw new HttpError(`${a.asset_tag} was just checked out: check it in first.`, 409);
    const label = await t.get('SELECT id FROM status_labels WHERE name = $1', [S.stockLabel]);
    await t.run(`INSERT INTO asset_condition_events (asset_id, from_status, to_status, remarks, fault_category, tag_source, tag_confidence, site, location_id,
        repair_cost, vendor, advice, source, updated_by, issue_type) VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, $7, $8, $9, $10, $11, $12::jsonb, 'manual', $13, $14)`,
    [a.id, from, to, described, ['faulty', 'under_repair'].includes(to) ? category : null, tagSource, tag ? tag.confidence : null, a.site, a.location_id,
      cost, vendor, advice ? JSON.stringify(advice) : null, actor ? actor.id : null, issue ? issue.name : null]);
    await t.run(`INSERT INTO asset_conditions (asset_id, status, since, fault_category, faults, repairs, last_fault_at, last_repair_at, advice, updated_at)
        VALUES ($1, $2, CURRENT_TIMESTAMP, $3, $4, $5, $6, $7, $8::jsonb, CURRENT_TIMESTAMP)
      ON CONFLICT (asset_id) DO UPDATE SET status = EXCLUDED.status, since = CURRENT_TIMESTAMP,
        fault_category = COALESCE(EXCLUDED.fault_category, asset_conditions.fault_category),
        faults = asset_conditions.faults + EXCLUDED.faults, repairs = asset_conditions.repairs + EXCLUDED.repairs,
        last_fault_at = COALESCE(EXCLUDED.last_fault_at, asset_conditions.last_fault_at), last_repair_at = COALESCE(EXCLUDED.last_repair_at, asset_conditions.last_repair_at),
        advice = EXCLUDED.advice, updated_at = CURRENT_TIMESTAMP`,
    [a.id, to, category, to === 'faulty' ? 1 : 0, to === 'repaired' ? 1 : 0, to === 'faulty' ? new Date() : null, to === 'repaired' ? new Date() : null,
      advice ? JSON.stringify(advice) : null]);
    await t.run('UPDATE assets SET status = $1, status_label_id = COALESCE($2, status_label_id), updated_at = CURRENT_TIMESTAMP WHERE id = $3',
      [S.assetStatus, label ? label.id : null, a.id]);
    await require('../assetLifecycleService').record({ asset_id: a.id, event_type: `condition_${to}`, title: LIFECYCLE_TITLES[to],
      detail: [category && ['faulty', 'under_repair'].includes(to) && `${faults.CATEGORIES[category]} fault`, described, vendor && `vendor ${vendor}`,
        cost != null && `cost ${inr(cost)}`, advice && `AI advice: ${advice.label}`, a.site].filter(Boolean).join(' · '), actor }, t);
    await ledger.record({ module_key: 'assets', item_id: a.id, movement_type: S.movement, direction: S.direction, quantity: 1,
      to_location_id: a.location_id, effective_status: S.assetStatus, reason: `Condition: ${S.label}${category && ['faulty', 'under_repair'].includes(to) ? ` (${faults.CATEGORIES[category]})` : ''}`,
      reference: `Faulty & Repairs`, notes: described || null, created_by: actor ? actor.id : null }, t);
  });
  await audit.log(actor ? actor.id : null, 'ASSET_CONDITION', `Asset #${a.id} (${a.asset_tag}): ${STATUSES[from].label} -> ${S.label}${described ? `: ${described.slice(0, 200)}` : ''}`);
  fitCache = { at: 0, value: null };
  // Drafted for a new joinee? Not any more: the New Joinees agent drafts another laptop.
  if (to !== 'available') await Promise.resolve().then(() => require('../newJoineeService').ensureDrafts()).catch(() => {});
  if (to === 'faulty') {
    await tellTeam('repair_faulty', `Faulty: ${a.asset_tag} at ${a.site || a.location_name || 'unknown site'}`,
      `${a.model_number || a.name} ${a.asset_tag} was marked Faulty by ${actor ? actor.name : 'someone'}: ${described}\n`
      + `Fault: ${faults.CATEGORIES[category] || 'Other'}${tagSource === 'ai' && tag ? ` (AI, ${Math.round(tag.confidence * 100)}% sure)` : ''}. `
      + `AI advice: ${advice.label}. ${advice.reasons.join(' ')}`);
  }
  return { from, to, tag, category, advice, issue };
}

// Called after a check-in with the condition Damaged / Needs repair: recorded here too (the check-in
// already set the stock status).
async function fromCheckin(assetId, condition, notes, user) {
  if (!(await repo.installed())) return;
  const c = String(condition || '').toLowerCase();
  const to = ['repair', 'needs repair', 'under_repair'].includes(c) ? 'under_repair' : ['damaged', 'broken'].includes(c) ? 'faulty' : null;
  if (!to) return;
  const a = await loadOne(assetId);
  if (!a) return;
  const remarks = clean(notes, 1000);
  const tag = remarks ? await tagRemarks(remarks) : null;
  const category = tag ? tag.category : null;
  await db.tx(async t => {
    const prev = await t.get('SELECT status FROM asset_conditions WHERE asset_id = $1', [a.id]);
    await t.run(`INSERT INTO asset_condition_events (asset_id, from_status, to_status, remarks, fault_category, tag_source, tag_confidence, site, location_id, source, updated_by)
      VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, $7, $8, $9, 'checkin', $10)`,
    [a.id, prev ? prev.status : 'available', to, remarks, category, tag ? 'ai' : null, tag ? tag.confidence : null, a.site, a.location_id, user ? user.id : null]);
    await t.run(`INSERT INTO asset_conditions (asset_id, status, fault_category, faults, last_fault_at) VALUES ($1, $2, $3, 1, CURRENT_TIMESTAMP)
      ON CONFLICT (asset_id) DO UPDATE SET status = EXCLUDED.status, since = CURRENT_TIMESTAMP, fault_category = COALESCE(EXCLUDED.fault_category, asset_conditions.fault_category),
        faults = asset_conditions.faults + 1, last_fault_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP`, [a.id, to, category]);
    if (to === 'faulty') {
      const label = await t.get(`SELECT id FROM status_labels WHERE name = 'Faulty'`);
      if (label) await t.run('UPDATE assets SET status_label_id = $1 WHERE id = $2', [label.id, a.id]);
    }
  });
  fitCache = { at: 0, value: null };
}

// ---------------- what the pages show ----------------
// One asset: condition, health, fault chance, advice, history, what the user may do.
async function assetView(scope, assetId) {
  const a = await loadOne(assetId);
  if (!a || !inScope(scope.view, a.site)) throw new HttpError('Asset not found.', 404);
  const x = withRisk(a, await fleetFit());
  const advice = a.advice || (a.condition === 'faulty' ? adviceFor(a, a.fault_category, await repo.repairCosts()) : null);
  return { asset: x, advice, events: await repo.events(a.id), next: a.assigned_to ? [] : TRANSITIONS[a.condition], canAct: inScope(scope.act, a.site) };
}

// The small panel on Hardware's asset page (null while the feature isn't installed).
async function assetSummary(assetId) {
  if (!(await repo.installed())) return null;
  const a = await loadOne(assetId);
  if (!a) return null;
  return { condition: a.condition, label: STATUSES[a.condition].label, color: STATUSES[a.condition].color, held: repo.HELD.includes(a.condition),
    health: a.health, repairs: a.repairs, faults: a.faults, last_repair_at: a.last_repair_at, last_fault_at: a.last_fault_at,
    fault_category: a.fault_category, advice: a.advice, fault: withRisk(a, await fleetFit()).fault };
}

// Recurring faults (last 12 months) by model, vendor and site, with a rate per 100 units.
function insights(faultRows, fleet) {
  const units = key => { const m = new Map(); for (const a of fleet) { const k = a[key] || 'Unknown'; m.set(k, (m.get(k) || 0) + 1); } return m; };
  const group = (key, unitKey) => {
    const n = new Map(), cats = new Map(), u = units(unitKey);
    for (const f of faultRows) {
      const k = f[key] || 'Unknown';
      n.set(k, (n.get(k) || 0) + 1);
      const c = cats.get(k) || {}; c[f.fault_category || 'other'] = (c[f.fault_category || 'other'] || 0) + 1; cats.set(k, c);
    }
    return [...n].filter(([, c]) => c >= 2).map(([k, c]) => {
      const top = Object.entries(cats.get(k)).sort((a, b) => b[1] - a[1])[0];
      return { name: k, faults: c, units: u.get(k) || 0, per100: u.get(k) ? Math.round(c / u.get(k) * 1000) / 10 : null, top: faults.CATEGORIES[top[0]] || 'Other', topShare: Math.round(top[1] / c * 100) };
    }).sort((a, b) => b.faults - a.faults || (b.per100 || 0) - (a.per100 || 0)).slice(0, 5);
  };
  return { model: group('model', 'model_number'), vendor: group('vendor', 'vendor'), site: group('site', 'site') };
}

// The dashboard: counts, the filtered list, insights, assets likely to fail, the stock forecast.
// filters: { status, site, q }.
async function dashboard(scope, filters = {}) {
  const all = (await loadAssets(`(c.name ~* '^laptops?$' OR ac.asset_id IS NOT NULL OR a.status IN ('damaged', 'repair'))`)).filter(a => inScope(scope.view, a.site));
  const laptops = all.filter(a => a.laptop);
  const fitted = await fleetFit(laptops);
  const reserved = await repo.joineeDrafts();
  const freeForJoinees = a => a.laptop && !a.assigned_to && a.status === 'available' && a.condition === 'available' && a.health.band !== 'poor'
    && !reserved.has(a.id) && stock.describeLaptop(a).usable;
  const counts = { faulty: 0, under_repair: 0, repaired: 0, scrapped: 0, for_joinees: 0, poor: 0 };
  for (const a of all) {
    if (counts[a.condition] !== undefined) counts[a.condition]++;
    if (freeForJoinees(a)) counts.for_joinees++;
    if (a.laptop && a.condition !== 'scrapped' && a.health.band === 'poor') counts.poor++;
  }
  const view = ['faulty', 'under_repair', 'repaired', 'scrapped', 'poor', 'at_risk', 'all'].includes(filters.status) ? filters.status : 'open';
  const site = filters.site || null;
  const q = clean(filters.q, 100).toLowerCase();
  let list = all.filter(a => (!site || a.site === site));
  list = view === 'open' ? list.filter(a => repo.HELD.includes(a.condition))
    : view === 'all' ? list.filter(a => a.condition !== 'available' || a.repairs || a.faults)
      : view === 'poor' ? list.filter(a => a.laptop && a.condition !== 'scrapped' && a.health.band === 'poor')
        : view === 'at_risk' ? list.filter(a => a.laptop && a.condition !== 'scrapped')
          : list.filter(a => a.condition === view);
  if (q) list = list.filter(a => [a.asset_tag, a.serial_number, a.model_number, a.name, a.assigned_name].some(v => String(v || '').toLowerCase().includes(q)));
  list = list.map(a => withRisk(a, fitted));
  if (view === 'at_risk') list = list.filter(a => a.fault.p >= 0.3 || a.health.band === 'poor').sort((a, b) => b.fault.p - a.fault.p);
  else list.sort((a, b) => String(b.condition_since || '').localeCompare(String(a.condition_since || '')) || a.health.score - b.health.score);
  const atRisk = laptops.filter(a => a.condition !== 'scrapped').map(a => withRisk(a, fitted)).filter(a => a.fault.p >= 0.3 || a.health.band === 'poor')
    .sort((a, b) => b.fault.p - a.fault.p);
  const faultRows = (await repo.recentFaults()).map(f => ({ ...f, site: f.site || null })).filter(f => inScope(scope.view, f.site));
  const sites = [...new Set(all.map(a => a.site).filter(Boolean))].sort();
  return { counts, view, site, q, list: list.slice(0, 500), total: list.length, atRisk: atRisk.slice(0, 10), atRiskTotal: atRisk.length,
    insights: insights(faultRows, all), faultsTotal: faultRows.length, sites, forecast: await forecast(scope, all, reserved), fleet: { rate: fitted.fleet, laptops: laptops.length } };
}

// Per site: laptops free for new joinees, faulty / in repair / repaired, the joinees due in the next
// 30 days without a drafted laptop, and how many more usually join (the office's weekly rate over the
// last 12 weeks): short when the joinees due outnumber the free laptops, low when the expected ones do.
const FORECAST_DAYS = 30;
async function forecast(scope, all, reserved) {
  const bySite = new Map();
  const row = s => bySite.get(s) || bySite.set(s, { site: s, for_joinees: 0, faulty: 0, under_repair: 0, repaired: 0 }).get(s);
  for (const a of all) {
    if (!a.site || !a.laptop) continue;
    if (repo.HELD.includes(a.condition)) row(a.site)[a.condition]++;
    else if (!a.assigned_to && a.status === 'available' && a.condition === 'available' && a.health.band !== 'poor' && !reserved.has(a.id) && stock.describeLaptop(a).usable) row(a.site).for_joinees++;
  }
  const { waiting, recent } = await repo.joineeDemand(FORECAST_DAYS);
  for (const w of waiting) { const s = stock.siteOf(w.location_name); if (s) row(s).waiting = (row(s).waiting || 0) + w.n; }
  for (const x of recent) { const s = stock.siteOf(x.location_name); if (s) row(s).weekly = (row(s).weekly || 0) + x.n / 12; }
  for (const r of bySite.values()) {
    const due = r.waiting || 0;
    const expectedMore = Math.max(0, Math.round((r.weekly || 0) * FORECAST_DAYS / 7) - due);
    if (!due && !expectedMore) continue;
    Object.assign(r, { waiting: due, expectedMore });
    const free = r.for_joinees, s = n => (n === 1 ? '' : 's');
    if (due > free) Object.assign(r, { status: 'short', text: `${due} joinee${s(due)} due in the next ${FORECAST_DAYS} days without a laptop and ${free} free: ${due - free} short.` });
    else if (due + expectedMore > free) Object.assign(r, { status: 'low', text: `${due} due and about ${expectedMore} more usually join: ${free} free may not be enough.` });
    else Object.assign(r, { status: 'ok', text: `${free} free laptop${s(free)} cover the ${due} due${expectedMore ? ` and about ${expectedMore} more` : ''}.` });
  }
  const rank = { short: 0, low: 1, ok: 2, undefined: 3 };
  return [...bySite.values()].filter(r => inScope(scope.view, r.site) && (r.faulty || r.under_repair || r.repaired || r.waiting || r.status))
    .sort((a, b) => rank[a.status] - rank[b.status] || (b.faulty + b.under_repair) - (a.faulty + a.under_repair));
}

// Plain-English search: the question read into filters, then the matching assets.
async function search(scope, question) {
  const cfg = await require('../assetPlanningService').loadConfig().catch(() => ({ cities: {} }));
  const all = (await loadAssets('TRUE')).filter(a => inScope(scope.view, a.site));
  const vocab = { sites: [...new Set([...all.map(a => a.site), ...Object.values(cfg.cities || {}).flat()].filter(Boolean))],
    cities: cfg.cities || {}, categories: [...new Set(all.map(a => a.category).filter(Boolean))] };
  const parsed = query.parse(question, vocab);
  const f = parsed.filters;
  if (!parsed.understood) return { parsed, rows: [], total: 0 };
  const fitted = f.risk ? await fleetFit() : null;
  const cmp = (v, r) => (r.op === '=' ? v === r.n : r.op === '>' ? v > r.n : v >= r.n);
  let rows = all.filter(a => (!f.category || a.category === f.category)
    && (!f.status || f.status.includes(a.condition))
    && (!f.repairs || cmp(Number(a.repairs) || 0, f.repairs))
    && (!f.faultCategory || f.faultCategory.includes(a.fault_category))
    && (!f.health || a.health.band === f.health)
    && (!f.sites || f.sites.includes(a.site))
    && (!f.model || f.model.every(w => `${a.model_number || ''} ${a.name || ''} ${a.vendor || ''}`.toLowerCase().includes(w)))
    && (!f.since || [a.last_fault_at, a.last_repair_at, a.condition_since && String(a.condition_since).slice(0, 10)].some(d => d && d >= f.since && (!f.until || d < f.until))));
  if (f.risk) rows = rows.map(a => withRisk(a, fitted)).filter(a => a.fault.p >= f.risk).sort((a, b) => b.fault.p - a.fault.p);
  return { parsed, rows: rows.slice(0, 300), total: rows.length };
}

// ---------------- lifecycle (timeline and export) ----------------
// Procured -> Allocated -> Returned -> Faulty -> Under Repair -> Repaired -> Reallocated / Scrapped.
async function lifecycle(assetId) {
  const id = parseInt(assetId, 10);
  const [a, assignments, conds] = await Promise.all([
    db.get(`SELECT id, asset_tag, purchase_date, created_at FROM assets WHERE id = $1`, [id]),
    db.query(`SELECT g.assigned_at, g.returned_at, g.checkin_condition, u.name AS holder FROM assignments g LEFT JOIN users u ON u.id = g.user_id WHERE g.asset_id = $1`, [id]),
    repo.timeline(id)]);
  if (!a) return [];
  const out = [];
  const d = v => (v instanceof Date ? v : new Date(v));
  if (a.purchase_date || a.created_at) out.push({ at: d(a.purchase_date || a.created_at), stage: 'Procured', detail: a.purchase_date ? 'Purchase date' : 'Added to the register' });
  const repairedAt = conds.filter(c => c.to_status === 'repaired').map(c => d(c.created_at).getTime());
  for (const g of assignments) {
    const reallocated = repairedAt.some(t => t < d(g.assigned_at).getTime());
    out.push({ at: d(g.assigned_at), stage: reallocated ? 'Reallocated' : 'Allocated', detail: `To ${g.holder || 'someone'}` });
    if (g.returned_at) out.push({ at: d(g.returned_at), stage: 'Returned', detail: g.checkin_condition ? `Condition: ${g.checkin_condition}` : '' });
  }
  for (const c of conds) {
    out.push({ at: d(c.created_at), stage: STATUSES[c.to_status] ? STATUSES[c.to_status].label : c.to_status, actor: c.actor,
      detail: [c.fault_category && faults.CATEGORIES[c.fault_category], c.remarks, c.vendor && `Vendor: ${c.vendor}`, c.repair_cost && `Cost: ${inr(c.repair_cost)}`, c.site].filter(Boolean).join(' · ') });
  }
  return out.sort((x, y) => x.at - y.at);
}

// For timelineService: the same stages as timeline events.
async function timelineEvents(assetId) {
  if (!(await repo.installed())) return [];
  // Check-outs and returns are already on the timeline (assignments); a check-out after a repair is marked.
  return (await lifecycle(assetId)).filter(e => !['Allocated', 'Returned'].includes(e.stage))
    .map(e => ({ created_at: e.at, title: `Lifecycle: ${e.stage}`, description: e.detail, actor: e.actor || 'System' }));
}

// ---------------- the daily check (Settings > Automations) ----------------
// Laptops likely to fail (30%+ chance of a fault in 90 days, or Poor health) are reported to the Asset
// Management Team, each again only after 30 days.
async function dailyWatch() {
  if (!(await repo.installed())) return 'Faulty & Repairs is not installed yet (database/repairs.sql).';
  const laptops = await loadAssets(`c.name ~* '^laptops?$'`);
  const fitted = await fleetFit(laptops);
  const flagged = laptops.filter(a => a.condition !== 'scrapped').map(a => withRisk(a, fitted)).filter(a => a.fault.p >= 0.3 || a.health.band === 'poor')
    .sort((a, b) => b.fault.p - a.fault.p);
  let seen = {};
  try { seen = JSON.parse(await settings.get('repairs', 'alerted', '{}') || '{}'); } catch (_) { seen = {}; }
  const now = Date.now(), fresh = flagged.filter(a => !seen[a.id] || now - Date.parse(seen[a.id]) > 30 * DAY);
  const keep = {};
  for (const a of flagged) keep[a.id] = fresh.includes(a) ? new Date(now).toISOString() : seen[a.id];
  await settings.set('repairs', 'alerted', JSON.stringify(keep), null);
  if (!fresh.length) return `${flagged.length} laptop(s) likely to fail; nothing new to report.`;
  const lines = fresh.slice(0, 15).map(a => `${a.asset_tag} ${a.model_number || ''} at ${a.site || a.location_name || '?'}: ${Math.round(a.fault.p * 100)}% chance of a fault in 90 days, health ${a.health.score} (${a.health.label})`);
  await tellTeam('repair_risk', `${fresh.length} laptop(s) likely to fail`, `${lines.join('\n')}${fresh.length > 15 ? `\n…and ${fresh.length - 15} more` : ''}\nOpen Faulty & Repairs > Likely to fail.`);
  return `${fresh.length} new laptop(s) likely to fail reported (${flagged.length} in all).`;
}

module.exports = { STATUSES, TRANSITIONS, loadAssets, fleetFit, tagRemarks, setStatus, fromCheckin, assetView, assetSummary, dashboard, insights,
  forecast, search, lifecycle, timelineEvents, dailyWatch, team };
