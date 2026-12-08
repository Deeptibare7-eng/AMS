// Predictive Asset Planning & Inventory Insights.
//
// Turns the staffing team's projected joiners (month x location, optionally designation) into a
// month-wise asset demand forecast and compares it with the stock that is really on the shelves:
//
//   Actual     : in-stock units from the Hardware register (the imported Asset Data Excel), using
//                the same site and "fit to hand out" rules as the New Joinee allocation agent
//                (stockSiteService.describeLaptop): stock site from Machine Name, not reserved for a
//                client/project, no fault noted, not old / low spec.
//   Predicted  : joiners x assets-per-joiner. Assets-per-joiner comes from history (the share of
//                employees in the register who hold each asset type, per city; the org-wide rate
//                when a city has too few holders) or from a configurable fixed rule.
//   Assumption : everything configurable (city -> stock sites, safety stock, lead time, overstock
//                threshold, unit prices when the register has none ...) is listed with the plan.
//
// Recommendations only: nothing here purchases, moves, edits or deletes an asset.
const db = require('../core/db');
const settings = require('./settingsService');
const stock = require('./stockSiteService');
const { readWorkbook } = require('../core/spreadsheet');
const { PREMIUM_PATTERN, ALLOCATION_RULES, ruleFor, canonicalDesignation } = require('./newJoineeService');
const { HttpError } = require('../core/helpers');

const SETTINGS_GROUP = 'asset_planning';
const SETTINGS_KEY = 'config';
const LAPTOP_RE = /^laptop$/i;
// Fixed planning rules (not configurable): desktops are never planned, and only devices still
// under warranty count as available stock.
const EXCLUDED_CATEGORIES = new Set(['desktop']);
const isPlannable = category => !EXCLUDED_CATEGORIES.has(String(category || '').trim().toLowerCase());
const SEGMENTS = { standard: 'Standard', premium: 'Premium' };

// Defaults are assumptions, not data: every one is shown on the page and can be changed there.
// City -> stock sites follows the site names of stockSiteService (Machine Name stock codes).
// Wilco Source and overseas stock are left out: they belong to other entities / countries.
const DEFAULT_CONFIG = {
  horizon_months: 3,
  fy_start_month: 1,            // first month of quarter Q1 (1 = calendar quarters, 4 = April–March year)
  cities: {
    Mumbai: ['Powai', 'Mindspace'],
    Pune: ['Pune EON', 'Pune Qubix'],
    Bangalore: ['Bangalore'],
    Hyderabad: ['Hyderabad'],
    Chennai: ['Chennai'],
    Gurugram: ['Gurugram'],
    Noida: ['Noida']
  },
  // category -> { enabled, mode: 'historical' | 'fixed', per_joiner }
  asset_types: {
    Laptop: { enabled: true, mode: 'historical', per_joiner: 1 },
    'Thin Client': { enabled: true, mode: 'historical', per_joiner: 0 }
  },
  min_city_sample: 30,          // holders needed before a city's own rate is used
  safety_stock_pct: 10,         // extra stock kept on top of predicted demand
  lead_time_days: 30,           // order this many days before the month a shortage starts
  overstock_months: 6,          // more cover than this = overstock
  min_transfer_units: 1,        // smallest transfer worth suggesting
  transfer_cost_per_unit: 0,    // INR per unit moved between cities (0 = not set)
  price_lookback_months: 24,    // purchases used for the median unit price
  unit_cost_override: {},       // item key -> INR, used instead of the register median
  premium_for_standard: false,  // may standard joiners take premium (MacBook / X1) stock?
  reserve_joinee_drafts: true   // laptops drafted for current joinees are not counted as free
};

// ---------------- helpers ----------------
const num = (v, def, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};
const monthLabel = key => {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
};
const monthKeyOf = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const addMonths = (key, n) => {
  const [y, m] = key.split('-').map(Number);
  return monthKeyOf(new Date(Date.UTC(y, m - 1 + n, 1)));
};
const todayUtc = () => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); };
const isoDate = d => d.toISOString().slice(0, 10);
const itemKey = (category, segment) => `${category}|${segment || ''}`;
const itemLabel = (category, segment) => (segment ? `${category} (${SEGMENTS[segment]})` : category);
const cityName = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);

// ---------------- quarters ----------------
// Quarter keys are "<year>-Q<n>", where <year> is the calendar year in which that quarter year starts.
const shortMonth = key => monthLabel(key).split(' ')[0];
function quarterOfMonth(key, fyStart = 1) {
  const [y, m] = key.split('-').map(Number);
  const offset = (m - fyStart + 12) % 12;
  return `${m >= fyStart ? y : y - 1}-Q${Math.floor(offset / 3) + 1}`;
}
function quarterMonths(qKey, fyStart = 1) {
  const m = /^(\d{4})-Q([1-4])$/.exec(String(qKey || ''));
  if (!m) return null;
  const first = addMonths(`${m[1]}-${String(fyStart).padStart(2, '0')}`, (Number(m[2]) - 1) * 3);
  return [first, addMonths(first, 1), addMonths(first, 2)];
}
function quarterLabel(qKey, fyStart = 1) {
  const months = quarterMonths(qKey, fyStart);
  if (!months) return '';
  const [y, q] = qKey.split('-');
  const year = fyStart === 1 ? y : `FY ${y}-${String(Number(y) + 1).slice(2)}`;
  return `${q} ${year} (${shortMonth(months[0])}–${shortMonth(months[2])} ${months[2].slice(0, 4)})`;
}
// The four quarters of every quarter year from the current one to the one holding the last forecast month.
function quarterOptions(fyStart, forecastMonths, currentKey) {
  const firstYear = Number(quarterOfMonth(currentKey, fyStart).slice(0, 4));
  const lastYear = Math.max(firstYear, ...forecastMonths.map(m => Number(quarterOfMonth(m, fyStart).slice(0, 4))));
  const out = [];
  for (let y = firstYear; y <= lastYear; y++) for (let q = 1; q <= 4; q++) {
    const key = `${y}-Q${q}`, months = quarterMonths(key, fyStart);
    out.push({ key, year: y, quarter: `Q${q}`, label: quarterLabel(key, fyStart), months,
      range: `${shortMonth(months[0])}–${shortMonth(months[2])}`,
      past: months[2] < currentKey,
      forecast_months: months.filter(mk => mk >= currentKey && forecastMonths.includes(mk)).length });
  }
  return out;
}
const fyStartLabel = fyStart => {
  const first = `2000-${String(fyStart).padStart(2, '0')}`;
  return fyStart === 1 ? 'calendar quarters (Q1 = Jan–Mar)' : `quarter year starts in ${shortMonth(first)} (Q1 = ${shortMonth(first)}–${shortMonth(addMonths(first, 2))})`;
};

// ---------------- configuration ----------------
function normalizeConfig(raw = {}) {
  const c = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  const out = {
    horizon_months: Math.round(num(c.horizon_months, 3, 1, 12)),
    fy_start_month: Math.round(num(c.fy_start_month, 1, 1, 12)),
    min_city_sample: Math.round(num(c.min_city_sample, 30, 1, 100000)),
    safety_stock_pct: num(c.safety_stock_pct, 10, 0, 200),
    lead_time_days: Math.round(num(c.lead_time_days, 30, 0, 365)),
    overstock_months: num(c.overstock_months, 6, 1, 120),
    min_transfer_units: Math.round(num(c.min_transfer_units, 1, 1, 10000)),
    transfer_cost_per_unit: num(c.transfer_cost_per_unit, 0, 0, 1e7),
    price_lookback_months: Math.round(num(c.price_lookback_months, 24, 1, 240)),
    premium_for_standard: c.premium_for_standard === true || c.premium_for_standard === 'true',
    reserve_joinee_drafts: !(c.reserve_joinee_drafts === false || c.reserve_joinee_drafts === 'false'),
    cities: {}, asset_types: {}, unit_cost_override: {}
  };
  const cities = c.cities && typeof c.cities === 'object' ? c.cities : DEFAULT_CONFIG.cities;
  for (const [city, sites] of Object.entries(cities)) {
    const name = cityName(city);
    if (!name) continue;
    const list = (Array.isArray(sites) ? sites : String(sites || '').split(','))
      .map(s => String(s).trim()).filter(Boolean).slice(0, 20);
    out.cities[name] = [...new Set(list)];
  }
  const types = c.asset_types && typeof c.asset_types === 'object' ? c.asset_types : DEFAULT_CONFIG.asset_types;
  for (const [cat, t] of Object.entries(types)) {
    const name = String(cat).trim().slice(0, 100);
    if (!name || !t || typeof t !== 'object' || !isPlannable(name)) continue;
    out.asset_types[name] = {
      enabled: !(t.enabled === false || t.enabled === 'false'),
      mode: t.mode === 'fixed' ? 'fixed' : 'historical',
      per_joiner: num(t.per_joiner, 0, 0, 10)
    };
  }
  for (const [k, v] of Object.entries(c.unit_cost_override || {})) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0 && n < 1e8) out.unit_cost_override[String(k).slice(0, 120)] = n;
  }
  return out;
}

async function loadConfig() {
  const raw = await settings.get(SETTINGS_GROUP, SETTINGS_KEY, null);
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = null; }
  return normalizeConfig(parsed || DEFAULT_CONFIG);
}

async function saveConfig(input, user) {
  const cfg = normalizeConfig(input);
  if (!Object.keys(cfg.cities).length) throw new HttpError('Map at least one location to its stock sites.', 422);
  await settings.set(SETTINGS_GROUP, SETTINGS_KEY, JSON.stringify(cfg), user ? user.id : null);
  return cfg;
}

// ---------------- staffing forecast ----------------
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// 'Nov' -> the next November from today (this month counts); also 'Nov 2026', 'Nov-26', 'November',
// '2026-11', '2026-11-01', '11/2026'. Returns 'YYYY-MM' or null.
function parseMonth(v, today = todayUtc()) {
  const s = String(v || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/);
  if (m && +m[2] >= 1 && +m[2] <= 12) return `${m[1]}-${String(+m[2]).padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/.-](\d{4})$/);
  if (m && +m[1] >= 1 && +m[1] <= 12) return `${m[2]}-${String(+m[1]).padStart(2, '0')}`;
  m = s.match(/^([A-Za-z]{3})[A-Za-z]*\.?(?:[\s,'-]+(\d{2}|\d{4}))?$/);
  if (m && MONTHS[m[1].toLowerCase()]) {
    const mon = MONTHS[m[1].toLowerCase()];
    let year;
    if (m[2]) year = m[2].length === 2 ? 2000 + +m[2] : +m[2];
    else {
      year = today.getUTCFullYear();
      if (mon < today.getUTCMonth() + 1) year += 1; // a month already past means next year's
    }
    return `${year}-${String(mon).padStart(2, '0')}`;
  }
  return null;
}

function parseCount(v) {
  const s = String(v === undefined || v === null ? '' : v).replace(/,/g, '').trim();
  if (s === '' || s === '-') return 0;
  if (!/^\d+(\.0+)?$/.test(s)) return null;
  return parseInt(s, 10);
}

// Clean + merge rows: [{ month, city, designation, headcount }]. Throws a 422 listing every problem.
function validateForecastRows(rows, today = todayUtc()) {
  if (!Array.isArray(rows)) throw new HttpError('Forecast rows are missing.', 422);
  if (rows.length > 5000) throw new HttpError('Too many forecast rows (max 5000).', 422);
  const errors = [];
  const merged = new Map();
  rows.forEach((r, i) => {
    const at = r.__label || `Row ${i + 1}`;
    const month = parseMonth(r.month, today);
    const city = cityName(r.city);
    const count = parseCount(r.headcount);
    if (!month) errors.push(`${at}: month "${r.month || ''}" not recognized (use Nov, Nov 2026 or 2026-11)`);
    if (!city) errors.push(`${at}: location is empty`);
    if (count === null) errors.push(`${at}: joiners "${r.headcount}" is not a whole number`);
    if (!month || !city || count === null) return;
    const rawDesig = String(r.designation || '').replace(/\s+/g, ' ').trim();
    const designation = rawDesig ? canonicalDesignation(rawDesig).value.slice(0, 100) : '';
    const key = `${month}|${city.toLowerCase()}|${designation.toLowerCase()}`;
    const prev = merged.get(key);
    if (prev) prev.headcount += count;
    else merged.set(key, { month, city, designation, headcount: count });
  });
  if (errors.length) throw new HttpError(`Please fix the forecast: ${errors.slice(0, 8).join('; ')}${errors.length > 8 ? ` (+${errors.length - 8} more)` : ''}`, 422);
  return [...merged.values()];
}

async function listForecast() {
  return db.query(
    `SELECT f.id, TO_CHAR(f.forecast_month, 'YYYY-MM') AS month, f.city, f.designation, f.headcount, f.source,
            f.updated_at, u.name AS updated_by_name
       FROM staffing_forecasts f LEFT JOIN users u ON u.id = f.updated_by
      ORDER BY f.forecast_month, f.city, f.designation`);
}

// Replaces the forecast for every month present in `rows` (and for `clearMonths`), keeping other months.
async function saveForecast(rows, user, { source = 'manual', clearMonths = [] } = {}) {
  const clean = validateForecastRows(rows);
  const months = [...new Set([...clean.map(r => r.month), ...clearMonths.map(m => parseMonth(m)).filter(Boolean)])];
  if (!months.length) throw new HttpError('Add at least one forecast row.', 422);
  await db.tx(async t => {
    await t.run(`DELETE FROM staffing_forecasts WHERE TO_CHAR(forecast_month, 'YYYY-MM') = ANY($1::text[])`, [months]);
    for (const r of clean) {
      if (!r.headcount) continue;
      await t.run(
        `INSERT INTO staffing_forecasts (forecast_month, city, designation, headcount, source, updated_by)
         VALUES ($1::date, $2, $3, $4, $5, $6)`,
        [`${r.month}-01`, r.city, r.designation, r.headcount, source === 'upload' ? 'upload' : 'manual', user ? user.id : null]);
    }
  });
  return { months, rows: clean.filter(r => r.headcount).length, joiners: clean.reduce((s, r) => s + r.headcount, 0) };
}

const LONG_HEADERS = {
  month: /^(joining\s*(in|month)?|month|period|doj\s*month)$/i,
  city: /^(location|city|site|office|work\s*location|base\s*location)$/i,
  designation: /^(designation|role|job\s*role|title|job\s*title|band|grade)$/i,
  headcount: /^(joiners?|headcount|head\s*count|count|number|no\.?\s*of\s*joiners|projected\s*joiners|employees|qty|quantity)$/i
};

// Reads the staffing team's sheet. Two layouts:
//   wide (as e-mailed): "Joining in | Mumbai | Pune | ..." with one row per month
//   long: Month | Location | [Designation] | Joiners
// Returns rows for the editor; nothing is saved here.
async function parseForecastFile(buffer, filename, today = todayUtc()) {
  const sheets = await readWorkbook(buffer, filename);
  const sheet = sheets.find(s => s.rows.length) || sheets[0];
  if (!sheet || !sheet.rows.length) throw new HttpError('The file has no data rows.', 422);
  const H = sheet.headers;
  const find = re => H.find(h => re.test(h.trim()));
  const hMonth = find(LONG_HEADERS.month), hCity = find(LONG_HEADERS.city), hCount = find(LONG_HEADERS.headcount);
  const hDesig = find(LONG_HEADERS.designation);
  const rows = [];
  if (hMonth && hCity && hCount) {
    for (const r of sheet.rows) {
      rows.push({ __label: `Row ${r.__row}`, month: r[hMonth], city: r[hCity], designation: hDesig ? r[hDesig] : '', headcount: r[hCount] });
    }
  } else {
    const first = H[0];
    const cityCols = H.slice(1).filter(h => h && !/^(total|grand\s*total|sum)$/i.test(h));
    if (!first || !cityCols.length) {
      throw new HttpError('Unrecognized layout. Use "Joining in | Mumbai | Pune | ..." (one row per month) or columns Month, Location, Designation (optional), Joiners.', 422);
    }
    for (const r of sheet.rows) {
      if (/^(total|grand\s*total)$/i.test(String(r[first] || '').trim())) continue;
      for (const c of cityCols) {
        rows.push({ __label: `Row ${r.__row} (${c})`, month: r[first], city: c, designation: hDesig && hDesig !== first ? r[hDesig] : '', headcount: r[c] });
      }
    }
  }
  const clean = validateForecastRows(rows, today);
  return { sheet: sheet.name, rows: clean, joiners: clean.reduce((s, r) => s + r.headcount, 0) };
}

// ---------------- data from the register ----------------
// One in-stock unit (row with category, model_number and stock.LAPTOP_COLUMNS): its stock site and
// whether it can be planned as available stock, with the reason when it can't.
function describeStockUnit(r, today = isoDate(todayUtc())) {
  const info = stock.describeLaptop(r);
  const laptop = LAPTOP_RE.test(r.category);
  const fit = laptop ? info.usable : info.inSiteStock && !!info.site && !info.reserved && !info.faulty;
  // Out of warranty (or no warranty end recorded) = not planned as available stock.
  const inWarranty = !!r.warranty && r.warranty >= today;
  const usable = fit && inWarranty;
  const reason = usable ? null
    : fit ? (r.warranty ? 'Out of warranty' : 'Warranty end date not recorded')
    : info.returnedToClient ? 'Returned to client'
      : !info.inSiteStock ? 'No stock site in Machine Name'
        : !info.site ? 'Unknown stock site code'
          : info.reserved ? 'Reserved for a client / project'
            : info.faulty ? 'Fault noted' : 'Old / low spec';
  return { id: r.id, category: r.category, premium: laptop && PREMIUM_PATTERN.test(r.model_number || ''),
    site: info.site, usable, reason, grade: laptop ? info.grade : null, warranty: r.warranty ? String(r.warranty).slice(0, 10) : null };
}

async function loadInventory(cfg, planStartKey) {
  const categories = Object.keys(cfg.asset_types);
  const [units, holders, prices, pricesAll, drafts, lastImport] = await Promise.all([
    // Every unit in stock (status available, nobody holding it) of the planned asset types.
    db.query(
      `SELECT a.id, c.name AS category, a.model_number, a.stock_site, ${stock.LAPTOP_COLUMNS}
         FROM assets a JOIN asset_categories c ON c.id = a.category_id
        WHERE a.deleted_at IS NULL AND a.status = 'available' AND a.assigned_to IS NULL AND c.name = ANY($1::text[])`,
      [categories]),
    // Who holds what today (all Computing types): the historical allocation pattern.
    db.query(
      `SELECT a.assigned_to AS user_id, c.name AS category, l.name AS location_name
         FROM assets a JOIN asset_categories c ON c.id = a.category_id LEFT JOIN locations l ON l.id = a.location_id
        WHERE a.deleted_at IS NULL AND a.assigned_to IS NOT NULL`),
    db.query(
      `SELECT c.name AS category, (COALESCE(a.model_number, '') ~* $2) AS premium, COUNT(*)::int AS n,
              ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY a.purchase_cost))::int AS median,
              MIN(a.purchase_date) AS since
         FROM assets a JOIN asset_categories c ON c.id = a.category_id
        WHERE a.deleted_at IS NULL AND a.purchase_cost > 0 AND c.name = ANY($1::text[])
          AND a.purchase_date >= CURRENT_DATE - make_interval(months => $3::int)
        GROUP BY 1, 2`, [categories, PREMIUM_PATTERN.source, cfg.price_lookback_months]),
    db.query(
      `SELECT c.name AS category, (COALESCE(a.model_number, '') ~* $2) AS premium, COUNT(*)::int AS n,
              ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY a.purchase_cost))::int AS median
         FROM assets a JOIN asset_categories c ON c.id = a.category_id
        WHERE a.deleted_at IS NULL AND a.purchase_cost > 0 AND c.name = ANY($1::text[])
        GROUP BY 1, 2`, [categories, PREMIUM_PATTERN.source]),
    // Laptops already drafted for joinees who join before the plan starts (they are spoken for).
    db.query(
      `SELECT nj.draft_laptop_asset_id AS asset_id FROM new_joinees nj
        WHERE nj.allocation_status = 'draft' AND nj.draft_laptop_asset_id IS NOT NULL AND nj.date_of_joining < $1::date`,
      [`${planStartKey}-01`]),
    db.get(`SELECT MAX(created_at) AS at FROM import_jobs WHERE type IN ('assets', 'asset_register_sync') AND status = 'completed'`)
  ]);
  const today = isoDate(todayUtc());
  // Faulty, under-repair and repaired laptops (Faulty & Repairs) are not stock for joiners.
  const conditioned = await require('./repairs/repo').heldIds();
  return {
    units: units.map(r => {
      const u = describeStockUnit(r, today);
      return u.usable && conditioned.has(r.id) ? { ...u, usable: false, reason: 'Faulty, under repair or repaired (not for new joiners)' } : u;
    }),
    holders: holders.map(h => ({ user_id: h.user_id, category: h.category, site: stock.siteOf(h.location_name) })),
    prices, pricesAll,
    draftIds: new Set(drafts.map(d => d.asset_id)),
    lastImportAt: lastImport && lastImport.at
  };
}

// ---------------- the plan (pure: no database) ----------------
function computePlan({ cfg, forecast, inv, today = todayUtc(), quarter = null }) {
  const currentKey = monthKeyOf(today);
  const siteCity = new Map();
  for (const [city, sites] of Object.entries(cfg.cities)) for (const s of sites) if (!siteCity.has(s)) siteCity.set(s, city);
  const cityOfSite = s => (s && siteCity.get(s)) || null;
  const cityKey = name => Object.keys(cfg.cities).find(c => c.toLowerCase() === String(name).toLowerCase()) || name;

  // Plan months: the forecast months of the chosen quarter (from this month on), otherwise the
  // first `horizon_months` forecast months from this month on.
  const allMonths = [...new Set(forecast.map(f => f.month))].sort();
  const qMonths = quarter ? quarterMonths(quarter, cfg.fy_start_month) : null;
  if (quarter && !qMonths) throw new HttpError('Unknown quarter.', 422);
  const months = qMonths ? allMonths.filter(m => m >= currentKey && qMonths.includes(m))
    : allMonths.filter(m => m >= currentKey).slice(0, cfg.horizon_months);
  const pastRows = forecast.filter(f => f.month < currentKey).length;
  const laterRows = forecast.filter(f => f.month >= currentKey && !months.includes(f.month)).length;
  const rows = forecast.filter(f => months.includes(f.month)).map(f => ({ ...f, city: cityKey(f.city) }));

  // ---- historical allocation pattern: share of asset holders holding each type, per city
  const types = Object.entries(cfg.asset_types).filter(([, t]) => t.enabled).map(([category, t]) => ({ category, ...t }));
  const byUser = new Map();
  for (const h of inv.holders) {
    if (!byUser.has(h.user_id)) byUser.set(h.user_id, { cats: new Set(), cities: new Map() });
    const u = byUser.get(h.user_id);
    u.cats.add(h.category);
    const c = cityOfSite(h.site);
    if (c) u.cities.set(c, (u.cities.get(c) || 0) + 1);
  }
  const hist = { org: { holders: 0, with: {} }, city: {} };
  for (const u of byUser.values()) {
    const top = [...u.cities.entries()].sort((a, b) => b[1] - a[1])[0];
    const buckets = [hist.org];
    if (top) { hist.city[top[0]] = hist.city[top[0]] || { holders: 0, with: {} }; buckets.push(hist.city[top[0]]); }
    for (const b of buckets) {
      b.holders++;
      for (const c of u.cats) b.with[c] = (b.with[c] || 0) + 1;
    }
  }
  const rateCache = new Map();
  function rateFor(type, city) {
    const k = `${type.category}|${city}`;
    if (rateCache.has(k)) return rateCache.get(k);
    let r;
    if (type.mode === 'fixed') r = { rate: type.per_joiner, source: 'fixed rule', basis: `${type.per_joiner} per joiner (configured rule)` };
    else {
      const h = hist.city[city];
      if (h && h.holders >= cfg.min_city_sample) {
        r = { rate: (h.with[type.category] || 0) / h.holders, source: `history: ${city}`,
          basis: `${(h.with[type.category] || 0).toLocaleString('en-IN')} of ${h.holders.toLocaleString('en-IN')} asset holders in ${city} have a ${type.category}` };
      } else if (hist.org.holders) {
        r = { rate: (hist.org.with[type.category] || 0) / hist.org.holders, source: 'history: organisation',
          basis: `${(hist.org.with[type.category] || 0).toLocaleString('en-IN')} of ${hist.org.holders.toLocaleString('en-IN')} asset holders organisation-wide have a ${type.category}` +
            (h ? ` (${city} has only ${h.holders} holders)` : ` (no holders mapped to ${city})`) };
      } else {
        r = { rate: type.per_joiner, source: 'fixed rule (no history)', basis: `No allocation history in the register; ${type.per_joiner} per joiner assumed` };
      }
    }
    rateCache.set(k, r);
    return r;
  }

  // ---- predicted demand cells: item x city x month (+ designation breakdown)
  const segmentOf = (category, designation) => {
    if (!LAPTOP_RE.test(category)) return '';
    return designation && ruleFor(designation).premiumOnly ? 'premium' : 'standard';
  };
  const cells = new Map();     // item|city|month -> { exact, joiners }
  const desigCells = [];       // for designation filtering on the page
  const cityRows = new Map();  // city -> joiners
  for (const f of rows) {
    cityRows.set(f.city, (cityRows.get(f.city) || 0) + f.headcount);
    for (const t of types) {
      const r = rateFor(t, f.city);
      const seg = segmentOf(t.category, f.designation);
      const exact = f.headcount * r.rate;
      const k = `${itemKey(t.category, seg)}|${f.city}|${f.month}`;
      const c = cells.get(k) || { item: itemKey(t.category, seg), city: f.city, month: f.month, exact: 0, joiners: 0 };
      c.exact += exact; c.joiners += f.headcount;
      cells.set(k, c);
      desigCells.push({ item: c.item, city: f.city, month: f.month, designation: f.designation || '', joiners: f.headcount,
        units: Math.round(exact * 100) / 100 });
    }
  }
  const demandCells = [...cells.values()].map(c => ({ ...c, units: Math.round(c.exact) }));

  // A later quarter starts with the stock left after the joiners of the forecast months before it.
  const priorMonths = qMonths ? allMonths.filter(m => m >= currentKey && m < qMonths[0]) : [];
  const priorExact = new Map(); // item|city -> predicted units used before the quarter
  for (const f of forecast.filter(x => priorMonths.includes(x.month))) {
    const city = cityKey(f.city);
    for (const t of types) {
      const k = `${itemKey(t.category, segmentOf(t.category, f.designation))}|${city}`;
      priorExact.set(k, (priorExact.get(k) || 0) + f.headcount * rateFor(t, city).rate);
    }
  }

  // ---- actual stock: usable units per item x city (+ per site), and what can't be issued
  const avail = new Map();    // item|city -> { usable, sites: {site: n}, good, acceptable }
  const outside = new Map();  // site -> usable units at sites not mapped to a planning city
  const unusable = new Map(); // site|reason -> n
  let reservedDrafts = 0;
  const premiumOk = cfg.premium_for_standard;
  for (const u of inv.units) {
    if (u.usable && cfg.reserve_joinee_drafts && inv.draftIds.has(u.id)) { reservedDrafts++; continue; }
    if (!u.usable) {
      const k = `${u.site || '(no site)'}|${u.category}|${u.reason}`;
      unusable.set(k, (unusable.get(k) || 0) + 1);
      continue;
    }
    const city = cityOfSite(u.site);
    if (!city) { const k = `${u.site}|${u.category}`; outside.set(k, (outside.get(k) || 0) + 1); continue; }
    const seg = LAPTOP_RE.test(u.category) ? (u.premium ? 'premium' : 'standard') : '';
    const k = `${itemKey(u.category, seg)}|${city}`;
    const a = avail.get(k) || { usable: 0, sites: {}, good: 0, acceptable: 0 };
    a.usable++; a.sites[u.site] = (a.sites[u.site] || 0) + 1;
    if (u.grade === 'good') a.good++; else if (u.grade === 'acceptable') a.acceptable++;
    avail.set(k, a);
  }

  // ---- positions: demand vs availability per item x city
  const items = [];
  for (const t of types) {
    if (LAPTOP_RE.test(t.category)) items.push(itemKey(t.category, 'standard'), itemKey(t.category, 'premium'));
    else items.push(itemKey(t.category, ''));
  }
  const cities = [...new Set([...Object.keys(cfg.cities), ...rows.map(r => r.city)])];
  const pctBuffer = cfg.safety_stock_pct / 100;
  const positions = [];
  for (const item of items) {
    const [category, segment] = item.split('|');
    for (const city of cities) {
      let a = avail.get(`${item}|${city}`) || { usable: 0, sites: {}, good: 0, acceptable: 0 };
      const stockNow = a.usable, usedBefore = Math.min(stockNow, Math.round(priorExact.get(`${item}|${city}`) || 0));
      if (usedBefore) a = { ...a, usable: stockNow - usedBefore };
      // Standard joiners may draw on premium stock only when allowed (handled by pooling below).
      const byMonth = months.map(m => (demandCells.find(c => c.item === item && c.city === city && c.month === m) || { units: 0 }).units);
      const demand = byMonth.reduce((s, x) => s + x, 0);
      if (!demand && !stockNow) continue;
      positions.push({ item, category, segment, label: itemLabel(category, segment), city, sites: cfg.cities[city] || [],
        mapped: !!cfg.cities[city] && cfg.cities[city].length > 0,
        available: a.usable, stock_now: stockNow, used_before: usedBefore, site_stock: a.sites, good: a.good, acceptable: a.acceptable,
        demand, demand_by_month: byMonth, joiners: cityRows.get(city) || 0 });
    }
  }
  if (premiumOk) {
    // Premium stock left after premium demand tops up standard shortages in the same city.
    for (const p of positions.filter(x => x.segment === 'premium')) {
      const spare = Math.max(0, p.available - p.demand);
      const s = positions.find(x => x.category === p.category && x.segment === 'standard' && x.city === p.city);
      if (s && spare > 0) {
        const use = Math.min(spare, Math.max(0, s.demand + Math.ceil(s.demand * pctBuffer) - s.available));
        if (use > 0) { s.available += use; s.premium_borrowed = use; p.available -= use; p.lent_to_standard = use; }
      }
    }
  }
  for (const p of positions) {
    p.buffer = p.demand > 0 ? Math.ceil(p.demand * pctBuffer) : 0;
    p.net = p.available - p.demand - p.buffer;
    p.avg_monthly = months.length ? p.demand / months.length : 0;
    p.cover_months = p.avg_monthly > 0 ? Math.round((p.available / p.avg_monthly) * 10) / 10 : null;
    let run = p.available;
    p.monthly = months.map((m, i) => {
      const need = p.demand_by_month[i];
      const covered = Math.min(run, need);
      const row = { month: m, opening: run, demand: need, covered, short: need - covered };
      run -= covered;
      return row;
    });
    p.first_short_month = (p.monthly.find(r => r.short > 0) || {}).month || null;
    p.covered_by_stock = Math.min(p.available, p.demand);
    p.status = p.demand > p.available ? 'shortage'
      : p.net < 0 ? 'below_buffer'
        : p.demand === 0 ? 'idle'
          : p.cover_months !== null && p.cover_months > cfg.overstock_months ? 'overstock' : 'balanced';
    p.transfer_in = 0; p.transfer_out = 0; p.purchase = 0;
  }

  // ---- transfers: surplus cities (after their own demand + buffer) feed shortage cities
  const transfers = [];
  for (const item of items) {
    const ps = positions.filter(p => p.item === item);
    const donors = ps.filter(p => p.net > 0 && p.mapped).map(p => ({ p, left: p.net })).sort((a, b) => b.left - a.left);
    const receivers = ps.filter(p => p.net < 0)
      .sort((a, b) => String(a.first_short_month || '9999').localeCompare(String(b.first_short_month || '9999')) || a.net - b.net);
    for (const r of receivers) {
      let need = -r.net;
      for (const d of donors) {
        if (need <= 0) break;
        if (d.p.city === r.city || d.left <= 0) continue;
        const qty = Math.min(need, d.left);
        if (qty < cfg.min_transfer_units) continue;
        const fromSite = Object.entries(d.p.site_stock).sort((a, b) => b[1] - a[1])[0];
        transfers.push({ item, label: r.label, from_city: d.p.city, from_site: fromSite ? fromSite[0] : null, to_city: r.city,
          qty, needed_by: r.first_short_month || months[0] || null,
          donor_available: d.p.available, donor_demand: d.p.demand, donor_buffer: d.p.buffer, donor_cover_months: d.p.cover_months,
          receiver_available: r.available, receiver_demand: r.demand, receiver_buffer: r.buffer });
        d.left -= qty; d.p.transfer_out += qty; r.transfer_in += qty; need -= qty;
      }
    }
  }

  // ---- purchases: whatever transfers can't cover
  const priceOf = makePricer(cfg, inv, types);
  const purchases = [];
  for (const p of positions) {
    p.surplus_after = Math.max(0, p.net - p.transfer_out);
    const gap = Math.max(0, -p.net - p.transfer_in);
    p.purchase = gap;
    const pr = priceOf(p.item);
    p.unit_price = pr.price; p.price_basis = pr.basis;
    if (!gap) continue;
    // When does stock (own + transfers in) first run out?
    let run = p.available + p.transfer_in, shortMonth = null;
    for (let i = 0; i < months.length; i++) { run -= p.demand_by_month[i]; if (run < 0) { shortMonth = months[i]; break; } }
    const needMonth = shortMonth || months[0];
    const orderBy = new Date(Date.UTC(+needMonth.slice(0, 4), +needMonth.slice(5, 7) - 1, 1) - cfg.lead_time_days * 864e5);
    const shortageOnly = Math.max(0, p.demand - p.available - p.transfer_in);
    purchases.push({ item: p.item, label: p.label, city: p.city, qty: gap, shortage_units: shortageOnly, buffer_units: gap - shortageOnly,
      need_month: needMonth, stock_runs_out: shortMonth, order_by: isoDate(orderBy), urgent: orderBy <= today,
      unit_price: pr.price, price_basis: pr.basis, cost: pr.price ? gap * pr.price : null,
      available: p.available, transfer_in: p.transfer_in, demand: p.demand, buffer: p.buffer, mapped: p.mapped });
  }
  purchases.sort((a, b) => a.order_by.localeCompare(b.order_by) || b.qty - a.qty);

  // ---- money: buying new for every predicted unit (+buffer) vs this plan
  let baseline = 0, planSpend = 0, fromStock = 0, fromTransfers = 0, overstockValue = 0, priced = true;
  for (const p of positions) {
    const price = p.unit_price;
    if (!price) { if (p.demand) priced = false; continue; }
    baseline += (p.demand + p.buffer) * price;
    fromStock += Math.min(p.available, p.demand + p.buffer) * price;
    if (p.status === 'overstock' || p.status === 'idle') overstockValue += p.surplus_after * price;
  }
  for (const t of transfers) {
    const price = priceOf(t.item).price;
    if (price) { fromTransfers += t.qty * (price - cfg.transfer_cost_per_unit); planSpend += t.qty * cfg.transfer_cost_per_unit; }
  }
  for (const b of purchases) if (b.cost) planSpend += b.cost;
  const sum = (list, k) => list.reduce((s, x) => s + (x[k] || 0), 0);

  const summary = {
    joiners: rows.reduce((s, r) => s + r.headcount, 0),
    predicted_units: sum(positions, 'demand'),
    buffer_units: sum(positions, 'buffer'),
    available_units: sum(positions, 'available'),
    stock_now_units: sum(positions, 'stock_now'),
    used_before_units: sum(positions, 'used_before'),
    covered_by_stock: sum(positions, 'covered_by_stock'),
    transfer_units: sum(transfers, 'qty'),
    purchase_units: sum(purchases, 'qty'),
    shortage_units: sum(purchases, 'shortage_units'),
    urgent_purchases: purchases.filter(p => p.urgent).length,
    surplus_units: positions.filter(p => p.status === 'overstock' || p.status === 'idle').reduce((s, p) => s + p.surplus_after, 0),
    purchase_cost: Math.round(sum(purchases, 'cost')),
    baseline_cost: Math.round(baseline),
    plan_cost: Math.round(planSpend),
    savings: Math.round(baseline - planSpend),
    savings_from_stock: Math.round(fromStock),
    savings_from_transfers: Math.round(fromTransfers),
    overstock_value: Math.round(overstockValue),
    fully_priced: priced,
    reserved_for_drafts: reservedDrafts
  };

  const rates = [];
  for (const t of types) for (const city of [...new Set(rows.map(r => r.city))]) {
    const r = rateFor(t, city);
    rates.push({ category: t.category, city, rate: Math.round(r.rate * 1000) / 1000, source: r.source, basis: r.basis });
  }

  const unusableList = [...unusable.entries()].map(([k, n]) => { const [site, category, reason] = k.split('|'); return { site, city: cityOfSite(site), category, reason, units: n }; })
    .sort((a, b) => b.units - a.units);
  const outsideList = [...outside.entries()].map(([k, n]) => { const [site, category] = k.split('|'); return { site, category, units: n }; })
    .sort((a, b) => b.units - a.units);

  const plan = {
    today: isoDate(today),
    months: months.map(m => ({ key: m, label: monthLabel(m) })),
    period: qMonths ? { type: 'quarter', key: quarter, label: quarterLabel(quarter, cfg.fy_start_month), months: qMonths }
      : { type: 'horizon', label: `next ${cfg.horizon_months} forecast month${cfg.horizon_months > 1 ? 's' : ''}` },
    quarters: quarterOptions(cfg.fy_start_month, allMonths, currentKey), prior_months: priorMonths,
    past_forecast_rows: pastRows, later_forecast_rows: laterRows,
    cities, items: items.map(k => { const [c, s] = k.split('|'); return { key: k, category: c, segment: s, label: itemLabel(c, s) }; }),
    designations: [...new Set(rows.map(r => r.designation || ''))].sort(),
    forecast: rows, demand: demandCells.map(({ exact, ...c }) => c), demand_by_designation: desigCells,
    positions, transfers, purchases, rates, unusable: unusableList, outside: outsideList,
    summary
  };
  plan.insights = buildInsights(plan, cfg);
  plan.assumptions = assumptionsOf(cfg, plan, inv);
  return plan;
}

// Median purchase price per item from the register (Amount column), recent purchases first.
function makePricer(cfg, inv, types) {
  const cache = new Map();
  const fmt = n => `₹${Math.round(n).toLocaleString('en-IN')}`;
  return item => {
    if (cache.has(item)) return cache.get(item);
    const [category, segment] = item.split('|');
    let out;
    const override = cfg.unit_cost_override[item] || cfg.unit_cost_override[category];
    if (override) out = { price: override, basis: `${fmt(override)} per unit (configured assumption)`, kind: 'assumption' };
    else {
      const prem = segment === 'premium';
      const match = list => (list || []).filter(p => p.category === category && (segment ? p.premium === prem : true));
      const pick = list => {
        const m = match(list);
        if (!m.length) return null;
        // Several groups (no segment): weight the medians by count.
        const n = m.reduce((s, x) => s + x.n, 0);
        return { n, median: m.reduce((s, x) => s + x.median * x.n, 0) / n };
      };
      const recent = pick(inv.prices), all = pick(inv.pricesAll);
      if (recent && recent.n >= 3) out = { price: Math.round(recent.median), kind: 'actual',
        basis: `median of ${recent.n.toLocaleString('en-IN')} ${itemLabel(category, segment)} purchases in the last ${cfg.price_lookback_months} months (register Amount)` };
      else if (all && all.n >= 1) out = { price: Math.round(all.median), kind: 'actual',
        basis: `median of ${all.n.toLocaleString('en-IN')} ${itemLabel(category, segment)} purchases on record (register Amount; too few recent ones)` };
      else out = { price: null, kind: 'missing', basis: `no purchase price in the register for ${itemLabel(category, segment)} — set a unit cost in Assumptions` };
    }
    cache.set(item, out);
    return out;
  };
}

const inr = n => (n === null || n === undefined ? 'n/a' : `₹${Math.round(n).toLocaleString('en-IN')}`);
const n0 = n => Math.round(n || 0).toLocaleString('en-IN');

// Each insight carries the figures behind it, tagged actual (register) / input (staffing forecast) /
// predicted (model output) / assumption (configurable).
function buildInsights(plan, cfg) {
  const out = [];
  const S = plan.summary;
  const mLabel = k => (plan.months.find(m => m.key === k) || { label: k }).label;
  const horizon = plan.period.type === 'quarter' ? plan.period.label
    : plan.months.length ? `${plan.months[0].label} – ${plan.months[plan.months.length - 1].label}` : 'the plan period';
  if (!plan.months.length) {
    out.push({ id: 'no-forecast', severity: 'info', category: 'data', title: plan.period.type === 'quarter' ? `No staffing forecast for ${plan.period.label}` : 'No staffing forecast for the coming months',
      detail: 'Enter or upload the projected joiners (Forecast tab) to get demand predictions. Inventory figures below are still live.',
      why: ['The plan starts from the staffing forecast; without it there is no predicted demand.'], facts: [] });
    return out;
  }
  out.push({ id: 'total', severity: S.purchase_units ? 'high' : 'info', category: 'summary',
    title: S.purchase_units ? `${n0(S.purchase_units)} additional assets to procure for ${horizon}` : `Existing stock covers all predicted demand for ${horizon}`,
    detail: `${n0(S.joiners)} projected joiners → ${n0(S.predicted_units)} assets predicted (+${n0(S.buffer_units)} safety stock). ` +
      `${n0(S.covered_by_stock)} come from stock already at the right location, ${n0(S.transfer_units)} from transfers, ${n0(S.purchase_units)} need buying.`,
    why: ['Predicted assets = joiners × assets-per-joiner for each asset type and city (see Assumptions → allocation pattern).',
      `Safety stock of ${cfg.safety_stock_pct}% is kept on top of predicted demand.`,
      'Stock counts only units fit to hand out (same rules as the New Joinee allocation agent).'],
    facts: [
      { label: 'Projected joiners', value: n0(S.joiners), kind: 'input' },
      { label: 'Predicted assets', value: n0(S.predicted_units), kind: 'predicted' },
      { label: 'Usable stock in planned cities', value: n0(S.available_units), kind: 'actual' },
      { label: 'Safety stock', value: `${cfg.safety_stock_pct}%`, kind: 'assumption' }] });

  for (const b of plan.purchases) {
    out.push({ id: `buy-${b.item}-${b.city}`, severity: b.urgent ? 'critical' : b.shortage_units ? 'high' : 'medium', category: 'purchase',
      city: b.city, item: b.item, month: b.need_month,
      title: `Buy ${n0(b.qty)} × ${b.label} for ${b.city}${b.urgent ? ' — order now' : ` by ${b.order_by}`}`,
      detail: b.stock_runs_out
        ? `Stock runs out in ${mLabel(b.stock_runs_out)}. ${n0(b.shortage_units)} units cover the shortfall and ${n0(b.buffer_units)} restore the safety stock.`
        : `Demand is covered, but stock would fall below the ${cfg.safety_stock_pct}% safety level; ${n0(b.qty)} units restore it (optional).`,
      why: [
        `${b.city} needs ${n0(b.demand)} ${b.label} over the plan (+${n0(b.buffer)} safety stock) but has ${n0(b.available)} usable in stock` +
          (b.transfer_in ? ` and receives ${n0(b.transfer_in)} by transfer.` : '.'),
        b.mapped ? 'No other city has spare stock left for this item after covering its own demand and safety stock.'
          : `${b.city} is not mapped to any stock site, so all its demand has to be bought or transferred (map it in Assumptions).`,
        `Order-by date = start of ${mLabel(b.need_month)} minus ${cfg.lead_time_days} days lead time.`],
      facts: [
        { label: 'Predicted demand', value: n0(b.demand), kind: 'predicted' },
        { label: 'Usable stock', value: n0(b.available), kind: 'actual' },
        { label: 'Transfers in', value: n0(b.transfer_in), kind: 'predicted' },
        { label: 'Unit price', value: b.unit_price ? inr(b.unit_price) : 'not available', kind: b.unit_price ? 'actual' : 'assumption', note: b.price_basis },
        { label: 'Estimated cost', value: inr(b.cost), kind: 'predicted' },
        { label: 'Lead time', value: `${cfg.lead_time_days} days`, kind: 'assumption' }] });
  }

  for (const t of plan.transfers) {
    out.push({ id: `move-${t.item}-${t.from_city}-${t.to_city}`, severity: 'high', category: 'transfer', city: t.to_city, item: t.item, month: t.needed_by,
      title: `Transfer ${n0(t.qty)} × ${t.label} from ${t.from_city}${t.from_site && t.from_site !== t.from_city ? ` (${t.from_site})` : ''} to ${t.to_city}`,
      detail: `Re-uses idle stock instead of buying${t.needed_by ? `; needed in ${t.to_city} by ${mLabel(t.needed_by)}` : ''}.`,
      why: [
        `${t.from_city} has ${n0(t.donor_available)} usable units against ${n0(t.donor_demand)} predicted demand + ${n0(t.donor_buffer)} safety stock, so ${n0(t.qty)} can leave without creating a shortage there.`,
        `${t.to_city} has ${n0(t.receiver_available)} usable units against ${n0(t.receiver_demand)} predicted demand + ${n0(t.receiver_buffer)} safety stock.`,
        cfg.transfer_cost_per_unit ? `Transfer cost assumed at ${inr(cfg.transfer_cost_per_unit)} per unit.` : 'No transfer cost is set (Assumptions), so savings are before freight.'],
      facts: [
        { label: `Usable stock at ${t.from_city}`, value: n0(t.donor_available), kind: 'actual' },
        { label: `Predicted demand at ${t.from_city}`, value: n0(t.donor_demand), kind: 'predicted' },
        { label: `Usable stock at ${t.to_city}`, value: n0(t.receiver_available), kind: 'actual' },
        { label: `Predicted demand at ${t.to_city}`, value: n0(t.receiver_demand), kind: 'predicted' }] });
  }

  if (S.savings > 0) {
    out.push({ id: 'savings', severity: 'info', category: 'savings',
      title: `${inr(S.savings)} potential saving by using existing stock`,
      detail: `Buying new for every predicted unit would cost about ${inr(S.baseline_cost)}; this plan needs about ${inr(S.plan_cost)}.` +
        (S.fully_priced ? '' : ' Some items have no price in the register, so the figures are partial.'),
      why: ['Baseline = (predicted demand + safety stock) × median purchase price from the register.',
        'Plan = suggested purchases + transfer costs; units issued from existing stock cost nothing new.'],
      facts: [
        { label: 'Baseline (buy everything)', value: inr(S.baseline_cost), kind: 'predicted' },
        { label: 'From stock at the right location', value: inr(S.savings_from_stock), kind: 'predicted' },
        { label: 'From transfers', value: inr(S.savings_from_transfers), kind: 'predicted' },
        { label: 'Plan spend', value: inr(S.plan_cost), kind: 'predicted' }] });
  }

  for (const p of plan.positions.filter(x => x.status === 'shortage' || x.status === 'below_buffer')) {
    if (p.first_short_month && p.first_short_month === plan.months[0].key) {
      out.push({ id: `risk-${p.item}-${p.city}`, severity: 'critical', category: 'understock', city: p.city, item: p.item, month: p.first_short_month,
        title: `Understock risk: ${p.label} at ${p.city} runs short in ${mLabel(p.first_short_month)}`,
        detail: `${n0(p.monthly[0].demand)} predicted for ${mLabel(p.first_short_month)} against ${n0(p.available)} usable in stock.`,
        why: ['The very first plan month is already short, so purchase lead time may not be enough — a transfer is the fastest fix.'],
        facts: [{ label: 'Usable stock', value: n0(p.available), kind: 'actual' }, { label: 'Predicted demand (month 1)', value: n0(p.monthly[0].demand), kind: 'predicted' }] });
    }
  }

  for (const p of plan.positions.filter(x => x.status === 'overstock' && x.surplus_after > 0)
    .sort((a, b) => b.surplus_after - a.surplus_after).slice(0, 12)) {
    out.push({ id: `over-${p.item}-${p.city}`, severity: p.surplus_after >= 50 ? 'medium' : 'info', category: 'overstock', city: p.city, item: p.item,
      title: `Overstock: ${p.label} at ${p.city} covers ${p.cover_months} months of demand`,
      detail: `Hold purchases of ${p.label} for ${p.city}; ${n0(p.surplus_after)} units stay spare after the plan` +
        (p.unit_price ? ` (≈ ${inr(p.surplus_after * p.unit_price)} at today's purchase price).` : '.') +
        ' Offer them to other cities first, use them for refresh swaps, or dispose of the oldest units.',
      why: [`Months of cover = usable stock ÷ average monthly predicted demand = ${n0(p.available)} ÷ ${p.avg_monthly.toFixed(1)}, above the ${cfg.overstock_months}-month threshold.`],
      facts: [
        { label: 'Usable stock', value: n0(p.available), kind: 'actual' },
        { label: 'Predicted demand', value: n0(p.demand), kind: 'predicted' },
        { label: 'Transferred out by this plan', value: n0(p.transfer_out), kind: 'predicted' },
        { label: 'Overstock threshold', value: `${cfg.overstock_months} months`, kind: 'assumption' }] });
  }
  // Stock with no predicted demand at all: one insight per asset type across cities.
  const idle = new Map();
  for (const p of plan.positions.filter(x => x.status === 'idle' && x.surplus_after > 0)) {
    if (!idle.has(p.item)) idle.set(p.item, []);
    idle.get(p.item).push(p);
  }
  for (const [item, list] of idle) {
    const units = list.reduce((s, p) => s + p.surplus_after, 0);
    const price = list[0].unit_price;
    list.sort((a, b) => b.surplus_after - a.surplus_after);
    out.push({ id: `idle-${item}`, severity: units >= 100 ? 'medium' : 'info', category: 'overstock', item,
      title: `Overstock: ${n0(units)} × ${list[0].label} in stock with no predicted demand`,
      detail: list.slice(0, 6).map(p => `${p.city}: ${n0(p.surplus_after)}`).join(' · ') +
        (price ? ` (≈ ${inr(units * price)} at today's purchase price).` : '.') + ` Don't buy ${list[0].label} for these cities; review whether this stock is still needed.`,
      why: ['The staffing forecast leads to no demand for this asset type in these cities during the plan period ' +
        '(joiners × historical share of holders rounds to zero, or the rule is 0 per joiner).'],
      facts: list.slice(0, 6).map(p => ({ label: `Usable stock at ${p.city}`, value: n0(p.available), kind: 'actual' })) });
  }

  const notIssuable = plan.unusable.filter(u => u.city);
  if (notIssuable.length) {
    const total = notIssuable.reduce((s, u) => s + u.units, 0);
    const byReason = {};
    for (const u of notIssuable) byReason[u.reason] = (byReason[u.reason] || 0) + u.units;
    out.push({ id: 'unusable', severity: 'info', category: 'stock_quality',
      title: `${n0(total)} in-stock units in planned cities can't be issued to joiners`,
      detail: Object.entries(byReason).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r}: ${n0(n)}`).join(' · ') +
        '. They are excluded from availability; review them for repair, refresh or disposal.',
      why: ['Only devices still under warranty are planned as stock.',
        'Same fitness rules as the New Joinee allocation agent: stock site known from Machine Name, not reserved, no fault noted, not old / low spec (laptops).'],
      facts: Object.entries(byReason).map(([r, n]) => ({ label: r, value: n0(n), kind: 'actual' })) });
  }
  if (plan.outside.length) {
    const total = plan.outside.reduce((s, u) => s + u.units, 0);
    out.push({ id: 'outside', severity: 'info', category: 'data',
      title: `${n0(total)} usable units sit at sites outside the planned cities`,
      detail: plan.outside.slice(0, 6).map(o => `${o.site}: ${n0(o.units)} ${o.category}`).join(' · ') + '. Map a site to a city in Assumptions to use it.',
      why: ['Only sites mapped to a city in Assumptions are counted for that city and can donate transfers.'],
      facts: plan.outside.slice(0, 6).map(o => ({ label: `${o.site} (${o.category})`, value: n0(o.units), kind: 'actual' })) });
  }
  const unmapped = [...new Set(plan.forecast.map(r => r.city))].filter(c => !cfg.cities[c] || !cfg.cities[c].length);
  if (unmapped.length) {
    out.push({ id: 'unmapped', severity: 'medium', category: 'data', title: `No stock site mapped for: ${unmapped.join(', ')}`,
      detail: 'All demand for these locations is treated as needing a purchase or transfer. Map them to stock sites in Assumptions.',
      why: ['Stock is located by the site code in the register\'s Machine Name (e.g. "BL IT Stock" = Bangalore).'], facts: [] });
  }
  if (S.urgent_purchases) {
    out.unshift({ id: 'urgent', severity: 'critical', category: 'purchase',
      title: `${S.urgent_purchases} purchase${S.urgent_purchases > 1 ? 's are' : ' is'} already inside the ${cfg.lead_time_days}-day lead time`,
      detail: 'Raise these orders now or cover the first weeks with transfers.', why: ['Order-by date is today or earlier.'], facts: [] });
  }
  // Headline first, then by severity (stable within a severity).
  const rank = { critical: 0, high: 1, medium: 2, info: 3 };
  return out.sort((a, b) => (a.id === 'total' ? -1 : b.id === 'total' ? 1 : rank[a.severity] - rank[b.severity]));
}

function assumptionsOf(cfg, plan, inv) {
  const list = [
    { label: 'Plan period', value: plan.period.type === 'quarter' ? `${plan.period.label}: ${plan.months.map(m => m.label).join(', ') || 'no forecast'}`
      : `${cfg.horizon_months} months (${plan.months.map(m => m.label).join(', ') || 'no forecast'})`, kind: 'assumption' },
    { label: 'Quarters', value: fyStartLabel(cfg.fy_start_month), kind: 'assumption' },
    ...(plan.prior_months.length ? [{ label: 'Stock at quarter start', value: `usable stock today (${plan.summary.stock_now_units.toLocaleString('en-IN')}) minus the ${plan.summary.used_before_units.toLocaleString('en-IN')} units predicted for joiners in ${plan.prior_months.map(monthLabel).join(', ')}`, kind: 'predicted' }] : []),
    { label: 'Location → stock sites', value: Object.entries(cfg.cities).map(([c, s]) => `${c}: ${s.join(', ') || '—'}`).join(' · '), kind: 'assumption' },
    { label: 'Safety stock', value: `${cfg.safety_stock_pct}% of predicted demand`, kind: 'assumption' },
    { label: 'Purchase lead time', value: `${cfg.lead_time_days} days`, kind: 'assumption' },
    { label: 'Overstock threshold', value: `more than ${cfg.overstock_months} months of cover`, kind: 'assumption' },
    { label: 'Transfer cost', value: cfg.transfer_cost_per_unit ? `₹${cfg.transfer_cost_per_unit.toLocaleString('en-IN')} per unit` : 'not set (0)', kind: 'assumption' },
    { label: 'Premium laptops (MacBook / X1)', value: cfg.premium_for_standard ? 'may be issued to any designation' : 'kept for designations whose rule is premium (Senior Director, AVP)', kind: 'assumption' },
    { label: 'Laptops drafted for current joinees', value: cfg.reserve_joinee_drafts ? `not counted as free (${plan.summary.reserved_for_drafts} held)` : 'counted as free', kind: 'assumption' },
    { label: 'Inventory source', value: `Hardware register — the Asset Data Excel imported via Import Data${inv.lastImportAt ? `, last synced ${new Date(inv.lastImportAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`, kind: 'actual' },
    { label: 'Usable stock rule', value: 'in a site\'s IT stock (Machine Name), still under warranty, not reserved for a client/project, no fault noted, laptops not old / low spec', kind: 'actual' },
    { label: 'Not planned', value: 'Desktops (excluded from planning) and any device whose warranty has ended', kind: 'assumption' },
    { label: 'Designation history', value: 'the register has no designation per holder, so designations only decide the laptop class (allocation rules), not quantities', kind: 'assumption' }
  ];
  for (const [cat, t] of Object.entries(cfg.asset_types)) {
    list.push({ label: `Allocation rule: ${cat}`, value: !t.enabled ? 'not planned' : t.mode === 'fixed' ? `${t.per_joiner} per joiner (fixed rule)`
      : `historical share of asset holders with a ${cat} (city rate when ≥ ${cfg.min_city_sample} holders, else organisation rate)`, kind: t.enabled && t.mode === 'historical' ? 'predicted' : 'assumption' });
  }
  return list;
}

// scenario (what-if, never saved): { headcount_pct, safety_stock_pct, lead_time_days, horizon_months }.
// Usable stock whose warranty ends soon: it stops counting as available, so the plan's stock shrinks.
// Grouped by location and asset type with 30 / 60 / 90 day buckets.
function warrantyExpiring(cfg, inv, today = todayUtc()) {
  const siteCity = new Map();
  for (const [city, sites] of Object.entries(cfg.cities)) for (const site of sites) if (!siteCity.has(site)) siteCity.set(site, city);
  const t0 = isoDate(today), plus = n => isoDate(new Date(today.getTime() + n * 864e5));
  const d30 = plus(30), d60 = plus(60), d90 = plus(90), groups = new Map();
  for (const u of inv.units) {
    if (!u.usable || !u.warranty || u.warranty < t0 || u.warranty > d90) continue;
    const city = siteCity.get(u.site); if (!city) continue;
    const k = `${city}|${u.category}`;
    const g = groups.get(k) || { city, category: u.category, within_30: 0, within_60: 0, within_90: 0, earliest: u.warranty };
    g.within_90++; if (u.warranty <= d60) g.within_60++; if (u.warranty <= d30) g.within_30++;
    if (u.warranty < g.earliest) g.earliest = u.warranty;
    groups.set(k, g);
  }
  return [...groups.values()].sort((a, b) => a.earliest.localeCompare(b.earliest) || b.within_90 - a.within_90);
}

async function getPlan(today = todayUtc(), { quarter = null, scenario = null } = {}) {
  let cfg = await loadConfig();
  let forecast = (await listForecast()).map(f => ({ month: f.month, city: f.city, designation: f.designation || '', headcount: f.headcount }));
  if (scenario) {
    const pick = {};
    for (const k of ['safety_stock_pct', 'lead_time_days', 'horizon_months']) {
      if (scenario[k] !== undefined && scenario[k] !== null && scenario[k] !== '' && Number.isFinite(Number(scenario[k]))) pick[k] = Number(scenario[k]);
    }
    cfg = normalizeConfig({ ...cfg, ...pick });
    const pct = Number(scenario.headcount_pct);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 500 && pct !== 100) {
      forecast = forecast.map(f => ({ ...f, headcount: Math.round(f.headcount * pct / 100) })).filter(f => f.headcount > 0);
    }
  }
  // Drafts for joiners before the first forecast month are reserved; later joiners (also before a
  // chosen quarter) are counted through the forecast instead.
  const startKey = [...new Set(forecast.map(f => f.month))].sort().find(m => m >= monthKeyOf(today)) || monthKeyOf(today);
  const inv = await loadInventory(cfg, startKey);
  const plan = computePlan({ cfg, forecast, inv, today, quarter });
  plan.config = cfg;
  plan.warranty_expiring = warrantyExpiring(cfg, inv, today);
  plan.forecast_all = forecast; // every stored month (the plan uses only the next horizon_months)
  plan.generated_at = new Date().toISOString();
  plan.source = { last_import_at: inv.lastImportAt, stock_units_scanned: inv.units.length, holders_scanned: inv.holders.length };
  return plan;
}

// ---------------- laptop inventory: what exists today, by location, model and quality ----------------
// Every laptop in the register (in stock, with an employee, or in another status), graded with the
// same Good / Acceptable / Old rule the allocation agent uses. Counted per location x model x state.
const OTHER_FAMILY = 'Other models';
function familyOfModel(model) {
  const m = String(model || '').toLowerCase();
  for (const rule of Object.values(ALLOCATION_RULES)) {
    if (rule.laptops.some(p => m.includes(String(p).toLowerCase()))) return rule.label;
  }
  return OTHER_FAMILY;
}

async function laptopOverview(today = todayUtc()) {
  const cfg = await loadConfig();
  const siteCity = new Map();
  for (const [city, sites] of Object.entries(cfg.cities)) for (const site of sites) if (!siteCity.has(site)) siteCity.set(site, city);
  const t0 = isoDate(today), d90 = isoDate(new Date(today.getTime() + 90 * 864e5));
  const rows = await db.query(
    `SELECT a.id, a.model_number, a.status, a.assigned_to, l.name AS location_name, ${stock.LAPTOP_COLUMNS}
       FROM assets a JOIN asset_categories c ON c.id = a.category_id LEFT JOIN locations l ON l.id = a.location_id
      WHERE a.deleted_at IS NULL AND c.name ~* '^laptop$'`);
  const groups = new Map(), models = new Map();
  for (const r of rows) {
    const info = stock.describeLaptop(r);
    const kind = r.assigned_to || r.status === 'assigned' ? 'deployed' : r.status === 'available' ? 'stock' : 'other';
    const site = kind === 'stock' ? info.site : stock.siteOf(r.location_name);
    const city = (site && siteCity.get(site)) || 'Unmapped';
    const model = String(r.model_number || '').replace(/\s+/g, ' ').trim() || 'Model not recorded';
    const family = familyOfModel(model);
    const k = `${city}|${model}|${kind}`;
    const g = groups.get(k) || { city, model, family, kind, total: 0, good: 0, acceptable: 0, old: 0, fit: 0, fit_good: 0,
      plannable: 0, not_issuable: 0, expiring_90: 0, out_of_warranty: 0 };
    g.total++; g[info.grade]++;
    const inWarranty = !!info.warranty && info.warranty >= t0;
    if (!inWarranty) g.out_of_warranty++;
    if (kind === 'stock') {
      if (info.usable) { g.fit++; if (info.grade === 'good') g.fit_good++; if (inWarranty) g.plannable++; }
      else g.not_issuable++;
      if (info.usable && inWarranty && info.warranty <= d90) g.expiring_90++;
    }
    groups.set(k, g);
    const m = models.get(model) || { model, family, total: 0 }; m.total++; models.set(model, m);
  }
  const designationFamily = { '': ALLOCATION_RULES.Engineer.label };
  for (const [d, rule] of Object.entries(ALLOCATION_RULES)) designationFamily[d] = rule.label;
  return {
    generated_at: new Date().toISOString(), today: t0,
    cities: [...Object.keys(cfg.cities), 'Unmapped'],
    models: [...models.values()].sort((a, b) => b.total - a.total || a.model.localeCompare(b.model)),
    families: [...new Set([...Object.values(ALLOCATION_RULES).map(r => r.label), OTHER_FAMILY])],
    designation_family: designationFamily,
    safety_stock_pct: cfg.safety_stock_pct,
    rows: [...groups.values()]
  };
}

async function categoryOptions() {
  return (await db.query(
    `SELECT c.name, COUNT(a.id)::int AS units FROM asset_categories c JOIN assets a ON a.category_id = c.id AND a.deleted_at IS NULL
      WHERE c.type = 'asset' GROUP BY c.name ORDER BY units DESC`)).map(r => r.name).filter(isPlannable);
}

async function siteOptions() {
  return (await db.query(
    `SELECT a.stock_site AS site, COUNT(*)::int AS units FROM assets a
      WHERE a.deleted_at IS NULL AND a.status = 'available' AND a.stock_site IS NOT NULL AND a.stock_site NOT LIKE '\\_%'
      GROUP BY 1 ORDER BY 2 DESC`)).map(r => r.site);
}

module.exports = {
  laptopOverview, DEFAULT_CONFIG, normalizeConfig, loadConfig, saveConfig,
  quarterOfMonth, quarterMonths, quarterLabel,
  parseMonth, validateForecastRows, listForecast, saveForecast, parseForecastFile,
  loadInventory, describeStockUnit, computePlan, getPlan, categoryOptions, siteOptions, monthLabel, monthKeyOf, isoDate, todayUtc
};
