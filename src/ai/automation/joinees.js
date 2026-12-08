// New Joinee recommendations (AI Phase 2): the laptops a joinee may get, ranked, each with a one-line
// reason; the onboarding kit; and the Idle Inventory widget.
//
// Which laptops: exactly the pool the existing allocation agent drafts from
// (newJoineeService.laptopPool: free, usable stock at the joinee's site per Machine Name, not faulty,
// under repair or in Poor health), minus laptops drafted for another joinee. Assigning one goes
// through the existing approval (saveReview + approveAllocation): same checks, checkout, ledger,
// audit and email. The AI only writes the reason text; it never picks or saves anything.
//
// Ranking, in the order the business asked for:
//   1. role fit   preferred model for the designation, then suitable, then over-spec (a premium
//                 laptop for a standard role), then below the standard (a non-premium laptop for a
//                 premium role, offered as an exception only);
//   2. oldest stock first, by month in stock (so laptops that came in the same month are then
//      ordered by the next rules);
//   3. warranty and condition: Good before Acceptable, healthier first, more warranty left first;
//   4. same location: bought for the joinee's own office first.
//
// "In stock since": the later of the stock date in Machine Name ("MS-ITSTOCK ON 28/04/2026") and the
// laptop's last return; else the day it was added to the register.
const db = require('../../core/db');
const settings = require('../../services/settingsService');
const audit = require('../../services/auditService');
const stock = require('../../services/stockSiteService');
const joinees = require('../../services/newJoineeService');
const aiService = require('../aiService');
const { HttpError } = require('../../core/helpers');

const DAY = 864e5;
const LIMIT = 5;
const IDLE_DAYS = 30;
const BAND = 30;   // days per "month in stock" band
const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);

// "MS-ITSTOCK ON 28/04/2026", "USIT-STOCK-03/11/2025", "L&T IT Stock 01/10/26" -> YYYY-MM-DD (day first).
function machineStockDate(machine) {
  const m = String(machine || '').match(/stock[^0-9]{0,8}(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?!\d)/i);
  if (!m) return null;
  const y = m[3].length === 2 ? `20${m[3]}` : m[3];
  const iso = `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const t = Date.parse(iso + 'T00:00:00Z');
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== iso || iso > today()) return null;
  return iso;
}

// row: { machine, last_returned, created_on } (dates as YYYY-MM-DD) -> { date, from }
function stockSince(row) {
  const options = [[machineStockDate(row.machine), 'stock date in Machine Name'], [row.last_returned || null, 'last returned']].filter(o => o[0]);
  if (options.length) {
    options.sort((a, b) => b[0].localeCompare(a[0]));
    return { date: options[0][0], from: options[0][1] };
  }
  return { date: row.created_on || null, from: 'added to the register' };
}

function warrantyText(expiry, on = today()) {
  if (!expiry) return { days: null, text: 'warranty not recorded' };
  const d = daysBetween(on, expiry);
  if (d < 0) return { days: d, text: `warranty ended ${expiry}` };
  const months = Math.floor(d / 30.4);
  return { days: d, text: months >= 1 ? `${months} month${months === 1 ? '' : 's'} of warranty left` : `${d} day${d === 1 ? '' : 's'} of warranty left` };
}

const FIT = ['Preferred model for', 'Suits a', 'Premium laptop, more than a', 'Below the standard for a'];
function fitOf(rule, l) {
  const model = String(l.model || '').toLowerCase();
  const preferred = rule.laptops.some(p => p && model.includes(p.toLowerCase()));
  const tier = preferred ? 0 : rule.premiumOnly ? (l.premium ? 1 : 3) : (l.premium ? 2 : 1);
  return { tier, preferred };
}

// Sort key comparison for recommendation items (exported for the tests).
function compare(a, b) {
  const health = x => (!x.health || x.health === 'good' ? 0 : 1);
  return a.fit.tier - b.fit.tier
    || Math.floor(b.days_in_stock / BAND) - Math.floor(a.days_in_stock / BAND)
    || (a.grade === 'good' ? 0 : 1) - (b.grade === 'good' ? 0 : 1)
    || health(a) - health(b)
    || (b.warranty_days ?? -1e6) - (a.warranty_days ?? -1e6)
    || (b.same_location ? 1 : 0) - (a.same_location ? 1 : 0)
    || b.days_in_stock - a.days_in_stock
    || a.id - b.id;
}

function templateReason(it, designation) {
  return [
    `${FIT[it.fit.tier]} ${designation}`,
    `${it.days_in_stock} day${it.days_in_stock === 1 ? '' : 's'} in stock`,
    it.summary.replace(/, warranty (to|ended) \d{4}-\d{2}-\d{2}$/, ''),
    it.warranty_text,
    it.same_location ? 'bought for this office' : null
  ].filter(Boolean).join(' · ');
}

async function details(ids) {
  if (!ids.length) return new Map();
  const rows = await db.query(`SELECT a.id, a.asset_tag, a.serial_number, a.name, a.model_number, am.name AS model_name, a.location_id, l.name AS location_name,
      TO_CHAR(a.purchase_date, 'YYYY-MM-DD') AS purchase_date, TO_CHAR(a.warranty_expiry, 'YYYY-MM-DD') AS warranty_expiry,
      TO_CHAR(a.created_at, 'YYYY-MM-DD') AS created_on, a.condition_grade, a.custom_fields_data->>'Machine Name' AS machine,
      (SELECT TO_CHAR(MAX(x.returned_at), 'YYYY-MM-DD') FROM assignments x WHERE x.asset_id = a.id) AS last_returned
    FROM assets a LEFT JOIN asset_models am ON am.id = a.asset_model_id LEFT JOIN locations l ON l.id = a.location_id
    WHERE a.id = ANY($1::int[])`, [ids]);
  return new Map(rows.map(r => [r.id, r]));
}

async function joineeRow(id) {
  const j = await db.get(`SELECT nj.id, nj.name, nj.employee_id, nj.designation, nj.location_id, nj.allocation_status, nj.draft_laptop_asset_id,
      nj.draft_headphone_accessory_id, nj.version, l.name AS location_name, hp.name AS headphone_name
    FROM new_joinees nj LEFT JOIN locations l ON l.id = nj.location_id LEFT JOIN accessories hp ON hp.id = nj.draft_headphone_accessory_id
    WHERE nj.id = $1`, [id]);
  if (!j) throw new HttpError('New joinee not found.', 404);
  return j;
}

// The onboarding kit: the laptop (chosen on screen), the drafted headphones, and what else is in
// stock at the joinee's office. Suggestions only: nothing here is assigned.
async function kit(j) {
  const others = j.location_id ? await db.query(`SELECT c.name, SUM(a.available_qty)::int AS available FROM accessories a JOIN asset_categories c ON c.id = a.category_id
      WHERE a.deleted_at IS NULL AND a.location_id = $1 AND a.available_qty > 0 AND c.name <> 'Headphone' GROUP BY c.name ORDER BY c.name LIMIT 8`, [j.location_id]).catch(() => []) : [];
  const headphonesHere = j.location_id ? await db.get(`SELECT COALESCE(SUM(a.available_qty), 0)::int AS n FROM accessories a JOIN asset_categories c ON c.id = a.category_id
      WHERE a.deleted_at IS NULL AND a.location_id = $1 AND c.name = 'Headphone'`, [j.location_id]).catch(() => ({ n: 0 })) : { n: 0 };
  return { headphones: j.headphone_name || null, headphones_in_stock: headphonesHere.n, accessories: others };
}

// -> { joinee, site, total, items: [...], kit, ai: { ready, reason } }
async function recommend(joineeId, { limit = LIMIT } = {}) {
  const j = await joineeRow(joineeId);
  const rule = joinees.ruleFor(j.designation);
  const site = stock.siteOf(j.location_name);
  const head = { id: j.id, name: j.name, employee_id: j.employee_id, designation: j.designation, location_name: j.location_name, site,
    rule: rule.label, version: j.version, allocated: j.allocation_status === 'allocated', draft_laptop_id: j.draft_laptop_asset_id };
  const ai = await aiService.status('joinee');
  if (head.allocated) return { joinee: head, total: 0, items: [], kit: null, ai: { ready: ai.ready, reason: ai.reason } };

  const pool = site ? await joinees.laptopPool(db) : [];
  const drafted = new Set((await db.query(`SELECT draft_laptop_asset_id AS id FROM new_joinees
      WHERE allocation_status IN ('draft', 'approving') AND draft_laptop_asset_id IS NOT NULL AND id <> $1`, [j.id])).map(r => r.id));
  const here = pool.filter(l => l.info.site === site && !drafted.has(l.id));
  const info = await details(here.map(l => l.id));
  const on = today();
  const items = here.map(l => {
    const d = info.get(l.id) || {};
    const since = stockSince(d);
    const w = warrantyText(d.warranty_expiry, on);
    const it = {
      id: l.id, asset_tag: l.tag, service_tag: d.serial_number || null, model: d.model_name || l.model, model_number: d.model_number || null,
      purchase_date: d.purchase_date || null, in_stock_since: since.date, in_stock_from: since.from,
      days_in_stock: since.date ? Math.max(0, daysBetween(since.date, on)) : 0,
      warranty_expiry: d.warranty_expiry || null, warranty_days: w.days, warranty_text: w.text,
      grade: l.info.grade, grade_label: stock.GRADES[l.info.grade], summary: l.info.summary, cpu: l.info.cpu.label, ram_gb: l.info.ram || null,
      health: l.health ? l.health.band : null, health_label: l.health ? l.health.label : null, condition: d.condition_grade || null,
      location_name: d.location_name || null, same_location: !!(j.location_id && d.location_id === j.location_id),
      premium: !!l.premium, fit: fitOf(rule, l), current_draft: l.id === j.draft_laptop_asset_id
    };
    it.fit.label = `${FIT[it.fit.tier]} ${j.designation}`;
    it.reason = templateReason(it, j.designation);
    return it;
  }).sort(compare);
  items.forEach((it, i) => { it.rank = i + 1; });
  return { joinee: head, total: items.length, items: items.slice(0, Math.max(1, Math.min(50, limit))), kit: await kit(j), ai: { ready: ai.ready, reason: ai.reason } };
}

// ---------------- the AI's one-line reasons ----------------
const REASONS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reasons'],
  properties: { reasons: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['asset_id', 'reason'],
    properties: { asset_id: { type: 'integer' }, reason: { type: 'string' } } } } }
};
const REASONS_SYSTEM = 'You help an IT asset team choose a laptop for a new employee. The laptops are already ranked by fixed rules: '
  + 'role fit first, then the oldest stock first (so idle laptops go out), then condition and warranty, then whether it was bought for the same office. '
  + 'For each laptop, write one plain sentence of at most 20 words saying why it sits at its rank for this joinee. '
  + 'Use only the facts given; never invent specs, prices or dates; do not suggest a different laptop or change the order.';
const cache = new Map();   // joinee + laptop ids -> { at, reasons }
const CACHE_MS = 60 * 60 * 1000;

// -> { ready, reason?, reasons: { [asset_id]: text }, cached? }. Never saved: shown next to the list.
async function aiReasons(joineeId, user) {
  const r = await recommend(joineeId);
  const st = await aiService.status('joinee');
  if (!st.ready) return { ready: false, reason: st.reason, reasons: {} };
  if (!r.items.length) return { ready: true, reasons: {} };
  const key = `${r.joinee.id}:${r.joinee.designation}:${r.items.map(i => `${i.id}/${Math.floor(i.days_in_stock / BAND)}`).join(',')}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ready: true, reasons: hit.reasons, cached: true };
  const facts = {
    joinee: { designation: r.joinee.designation, standard: r.joinee.rule, office: r.joinee.location_name, stock_site: r.joinee.site },
    laptops: r.items.map(i => ({ asset_id: i.id, rank: i.rank, model: i.model, role_fit: i.fit.label, days_in_stock: i.days_in_stock,
      grade: i.grade_label, processor: i.cpu, ram_gb: i.ram_gb, warranty: i.warranty_text, health: i.health_label, bought_for_same_office: i.same_location }))
  };
  const out = await aiService.extractJson('joinee', {
    system: REASONS_SYSTEM, schema: REASONS_SCHEMA, maxTokens: 2000, effort: 'low',
    content: [{ type: 'text', text: `Write the reasons for these ranked laptops:\n${JSON.stringify(facts)}` }]
  }, { userId: user ? user.id : null });
  const ids = new Set(r.items.map(i => i.id));
  const reasons = {};
  for (const x of out.data.reasons) {
    if (ids.has(x.asset_id) && !reasons[x.asset_id]) reasons[x.asset_id] = String(x.reason).replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  cache.set(key, { at: Date.now(), reasons });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return { ready: true, reasons, model: out.model };
}

// One click on a recommended laptop: the existing approval with that laptop (saveReview checks it,
// approveAllocation checks it out, assigns the drafted headphones and sends the email).
async function assign(joineeId, assetId, user, { version = null, rank = null } = {}) {
  const id = Number(joineeId), laptopId = Number(assetId);
  if (!(laptopId > 0)) throw new HttpError('Choose a laptop.', 422);
  const r = await joinees.approveAllocation(id, user, { version, edits: { laptop_asset_id: laptopId } });
  await audit.log(user ? user.id : null, 'JOINEE_RECOMMENDATION_ASSIGNED',
    `New joinee #${id}: recommended laptop #${laptopId}${rank ? ` (rank ${rank})` : ''} assigned from Recommended Assets.`).catch(() => {});
  return r;
}

// ---------------- Idle Inventory ----------------
let idleCache = null;
async function idleDays() {
  const n = parseInt(await settings.get('ai', 'idle_days', String(IDLE_DAYS)), 10);
  return n >= 1 && n <= 3650 ? n : IDLE_DAYS;
}

// Assets in stock and unassigned for more than X days (X: Settings > AI, default 30). Returned-to-
// client rows are not stock and are left out.
// category: one category name (e.g. 'Laptop'), or null for all.
async function idle({ days = null, limit = 8, category = null } = {}) {
  const x = days || await idleDays();
  const ck = `${x}|${category || ''}|${limit}`;
  if (idleCache && idleCache.key === ck && Date.now() - idleCache.at < 5 * 60 * 1000) return idleCache.data;
  const rows = await db.query(`SELECT a.id, a.asset_tag, a.name, a.model_number, c.name AS category, a.stock_site,
      a.custom_fields_data->>'Machine Name' AS machine, TO_CHAR(a.created_at, 'YYYY-MM-DD') AS created_on, TO_CHAR(r.returned, 'YYYY-MM-DD') AS last_returned
    FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id
    LEFT JOIN (SELECT asset_id, MAX(returned_at) AS returned FROM assignments GROUP BY asset_id) r ON r.asset_id = a.id
    WHERE a.deleted_at IS NULL AND a.assigned_to IS NULL AND LOWER(a.status) = 'available' AND COALESCE(a.stock_site, '') <> '_returned'
      AND ($1::text IS NULL OR c.name = $1)`, [category || null]);
  const on = today();
  const idleRows = [];
  for (const row of rows) {
    const s = stockSince(row);
    const d = s.date ? daysBetween(s.date, on) : null;
    if (d !== null && d > x) idleRows.push({ ...row, since: s.date, from: s.from, days: d });
  }
  const count = (key) => {
    const m = new Map();
    for (const r of idleRows) { const k = key(r) || 'Not set'; m.set(k, (m.get(k) || 0) + 1); }
    return [...m].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  };
  idleRows.sort((a, b) => b.days - a.days || a.id - b.id);
  const data = {
    days: x, category: category || null, in_stock: rows.length, total: idleRows.length,
    over_90: idleRows.filter(r => r.days > 90).length, over_180: idleRows.filter(r => r.days > 180).length,
    by_category: count(r => r.category).slice(0, 6),
    by_site: count(r => (r.stock_site && !r.stock_site.startsWith('_') ? r.stock_site : null)).slice(0, 6),
    oldest: idleRows.slice(0, limit).map(r => ({ id: r.id, asset_tag: r.asset_tag, name: r.model_number || r.name, category: r.category,
      site: r.stock_site && !r.stock_site.startsWith('_') ? r.stock_site : null, since: r.since, from: r.from, days: r.days })),
    counted_at: new Date().toISOString()
  };
  idleCache = { key: ck, at: Date.now(), data };
  return data;
}
idle.reset = () => { idleCache = null; redeployCache.clear(); };

// ---------------- Redeployment suggestions (Idle Inventory) ----------------
// The counts behind them, per stock site: laptops idle for more than X days (and how many of those
// are usable for a joinee), usable laptops not drafted for anyone, and joinees waiting (with and
// without a drafted laptop). Plus the idle count of the other categories. Read-only.
async function redeployFacts() {
  const x = await idleDays();
  const [laptops, all, pool, waiting] = await Promise.all([
    idle({ days: x, category: 'Laptop', limit: 1e6 }),
    idle({ days: x, limit: 0 }),
    joinees.laptopPool(db),
    db.query(`SELECT l.name AS location_name, nj.draft_laptop_asset_id FROM new_joinees nj LEFT JOIN locations l ON l.id = nj.location_id
      WHERE nj.allocation_status <> 'allocated'`)
  ]);
  const drafted = new Set(waiting.map(w => w.draft_laptop_asset_id).filter(Boolean));
  const usable = new Map(pool.filter(l => l.info.site && !drafted.has(l.id)).map(l => [l.id, l.info.site]));
  const sites = new Map();
  const at = name => { if (!sites.has(name)) sites.set(name, { site: name, idle_laptops: 0, usable_idle_laptops: 0, oldest_idle_days: 0, usable_laptops_free: 0, joinees_waiting: 0, joinees_without_laptop: 0 }); return sites.get(name); };
  for (const r of laptops.oldest) {
    if (!r.site) continue;
    const s = at(r.site);
    s.idle_laptops++;
    s.oldest_idle_days = Math.max(s.oldest_idle_days, r.days);
    if (usable.get(r.id) === r.site) s.usable_idle_laptops++;
  }
  for (const site of usable.values()) at(site).usable_laptops_free++;
  for (const w of waiting) {
    const site = stock.siteOf(w.location_name);
    if (!site) continue;
    const s = at(site);
    s.joinees_waiting++;
    if (!w.draft_laptop_asset_id) s.joinees_without_laptop++;
  }
  return {
    idle_days: x,
    sites: [...sites.values()].sort((a, b) => b.joinees_without_laptop - a.joinees_without_laptop || b.usable_idle_laptops - a.usable_idle_laptops || a.site.localeCompare(b.site)),
    idle_by_category: all.by_category.map(c => ({ category: c.name, idle: c.n })),
    idle_total: all.total, idle_over_180: all.over_180
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
// Rule-based suggestions (always available; the AI's replace them when asked).
function ruleSuggestions(f) {
  const out = [];
  const spare = new Map(f.sites.map(s => [s.site, Math.max(0, Math.min(s.usable_idle_laptops, s.usable_laptops_free - s.joinees_without_laptop))]));
  for (const need of f.sites.filter(s => s.joinees_without_laptop > 0 && s.usable_laptops_free === 0)) {
    let left = need.joinees_without_laptop;
    for (const donor of [...f.sites].filter(s => s.site !== need.site && spare.get(s.site) > 0).sort((a, b) => spare.get(b.site) - spare.get(a.site) || b.oldest_idle_days - a.oldest_idle_days)) {
      if (!left || out.length >= 3) break;
      const n = Math.min(left, spare.get(donor.site));
      out.push({ kind: 'move', from_site: donor.site, to_site: need.site, count: n,
        text: `Move ${plural(n, 'idle laptop')} from ${donor.site} stock to ${need.site}: ${plural(need.joinees_without_laptop, 'joinee')} there ${need.joinees_without_laptop === 1 ? 'has' : 'have'} no usable laptop, `
          + `while ${donor.site} has ${spare.get(donor.site)} usable idle for over ${f.idle_days} days. Update Machine Name when they arrive.` });
      spare.set(donor.site, spare.get(donor.site) - n);
      left -= n;
    }
  }
  for (const s of [...f.sites].filter(x => spare.get(x.site) >= 5).sort((a, b) => spare.get(b.site) - spare.get(a.site)).slice(0, 2)) {
    if (out.length >= 4) break;
    out.push({ kind: 'surplus', from_site: s.site, to_site: '', count: 0,
      text: `${s.site} has ${plural(spare.get(s.site), 'usable laptop')} idle for over ${f.idle_days} days (oldest ${s.oldest_idle_days} days)`
        + (s.joinees_waiting ? ` and ${plural(s.joinees_waiting, 'joinee')} waiting: New Joinees offers the oldest first.` : ' and no joinee waiting: offer them to sites that run short first.') });
  }
  for (const c of f.idle_by_category.filter(c => c.category && c.category !== 'Laptop' && c.idle >= 10).slice(0, 2)) {
    if (out.length >= 5) break;
    out.push({ kind: 'review', from_site: '', to_site: '', count: 0,
      text: `${c.idle.toLocaleString('en-US')} ${c.category} items idle for over ${f.idle_days} days: check whether they are still needed, then redeploy, return or retire them.` });
  }
  return out;
}

const REDEPLOY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['suggestions'],
  properties: { suggestions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'from_site', 'to_site', 'count'],
    properties: { text: { type: 'string' }, from_site: { type: 'string' }, to_site: { type: 'string' }, count: { type: 'integer' } } } } }
};
const REDEPLOY_SYSTEM = 'You help an IT asset team put idle stock back to use. You get counts per stock site: laptops idle for more than the given number of days, '
  + 'how many of them are usable for a new joinee, usable laptops not drafted for anyone, and joinees waiting (and how many have no laptop). '
  + 'Suggest up to 5 practical actions, most useful first, each one plain sentence of at most 35 words. '
  + 'For a move between sites give from_site and to_site exactly as listed and count (at most the from site\'s usable idle laptops). '
  + 'For any other idea leave from_site and to_site empty and count 0. Use only the numbers given; never invent sites, models, prices or dates.';
const redeployCache = new Map();

// -> { ready, reason?, source: 'rules' | 'ai', suggestions: [...], facts }. Suggestions only: nothing is moved or saved.
async function redeploy({ ai = false, user = null } = {}) {
  const facts = await redeployFacts();
  const rules = ruleSuggestions(facts);
  const st = await aiService.status('joinee');
  const base = { ready: st.ready, reason: st.reason, facts, source: 'rules', suggestions: rules };
  if (!ai || !st.ready) return base;
  const key = JSON.stringify(facts);
  const hit = redeployCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...base, source: 'ai', suggestions: hit.suggestions, cached: true };
  const out = await aiService.extractJson('joinee', {
    system: REDEPLOY_SYSTEM, schema: REDEPLOY_SCHEMA, maxTokens: 2000, effort: 'low',
    content: [{ type: 'text', text: `Suggest redeployment actions for this idle stock:\n${JSON.stringify(facts)}` }]
  }, { userId: user ? user.id : null });
  const known = new Map(facts.sites.map(s => [s.site, s]));
  const suggestions = [];
  for (const s of out.data.suggestions) {
    const text = String(s.text).replace(/\s+/g, ' ').trim().slice(0, 300);
    const from = s.from_site ? known.get(s.from_site) : null, to = s.to_site ? known.get(s.to_site) : null;
    if (!text || (s.from_site && !from) || (s.to_site && !to)) continue;                       // a site that isn't in the counts
    const move = !!(from && to && from !== to);
    if (move && !(s.count >= 1 && s.count <= from.usable_idle_laptops)) continue;             // more laptops than are idle there
    suggestions.push({ kind: move ? 'move' : 'other', from_site: from ? from.site : '', to_site: to ? to.site : '', count: move ? s.count : 0, text });
    if (suggestions.length >= 5) break;
  }
  if (!suggestions.length) return { ...base, ai_note: 'The AI had no suggestion that matched the counts, so these are the rule-based ones.' };
  redeployCache.set(key, { at: Date.now(), suggestions });
  if (redeployCache.size > 50) redeployCache.delete(redeployCache.keys().next().value);
  return { ...base, source: 'ai', suggestions, model: out.model };
}

module.exports = { recommend, aiReasons, assign, idle, idleDays, redeploy, redeployFacts, ruleSuggestions, machineStockDate, stockSince, warrantyText, fitOf, compare, REASONS_SCHEMA, REDEPLOY_SCHEMA, LIMIT, IDLE_DAYS };
