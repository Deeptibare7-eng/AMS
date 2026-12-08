// Laptop Inventory Analysis & Planning (a tab of Asset Planning).
//
// Every active laptop in the Hardware register (the imported Asset Data Excel) - allocated or in
// stock; retired ones are left out - counted by location, brand, model and condition, plus the
// laptop part of the Asset Planning forecast (next horizon_months) for future requirements.
//
//   Location   : allocated -> the site of the register's Asset Location; in stock -> the stock site
//                written in Machine Name (else the Asset Location). Sites are grouped into the
//                planning cities of the Asset Planning assumptions; other sites keep their name.
//   Assigned   : allocated to an employee.  In stock: not allocated (register "In Repository").
//   Available  : in stock and fit to issue - the same rule Asset Planning uses for usable stock
//                (known stock site, not reserved for a client/project, no fault noted, not old /
//                low spec, in warranty, not drafted for a joinee before the plan starts).
//   Condition  : Under Repair - an open repair record (Maintenance) or "repair" in Machine Name /
//                Remarks; Damaged - a fault noted (not working, faulty, broken, damaged ...);
//                otherwise the register quality grade: Good (<= 4 yrs, >= 16 GB), Average (the
//                "Acceptable" grade: <= 6 yrs, >= 8 GB), Poor (older or less RAM).
//
// Predictions for any filter selection (predictSelection) use only register facts:
//   Condition outlook  : the same grade rules applied at future dates (laptops age; RAM stays).
//   Warranty expiry    : the recorded warranty end dates, month by month.
//   Retirement outlook : yearly retirement probability by age, learned from the register (share of
//                        laptops bought N years ago that are now retired) - see retirementCurve.
//   Stock outlook      : selected laptops available to issue, minus warranty expiry, against the
//                        Asset Planning joiner demand of each city.
//   Replacement need   : laptops in use that are poor / damaged / in repair now or turn poor within
//                        12 months, priced at the register's median laptop purchase price.
//
// Read-only: nothing here changes an asset.
const db = require('../core/db');
const stock = require('./stockSiteService');
const { gradeLaptop } = require('./laptopInsightService');
const planning = require('./assetPlanningService');

const CONDITIONS = ['Good', 'Average', 'Poor', 'Damaged', 'Under Repair'];
const GRADE_CONDITION = { Good: 'Good', Acceptable: 'Average', Poor: 'Poor' };
const REPAIR_RE = /under\s*repair|in\s*repair|(?:sent|given)\s+(?:for|to)\s+repair|for\s+repair|repair\s*cent(?:er|re)|service\s*cent(?:er|re)|\brma\b/i;
const NOT_RECORDED = 'Not recorded';
const DRAFTED = 'Drafted for a new joinee';
// Models whose laptops in use are worth replacing (shown with the recommendation, used on the page).
const REPLACEMENT_RULE = { min_units: 5, min_share_pct: 25 };
const OUTLOOK_MONTHS = 12;
const MAX_AGE = 12;              // retirement table: ages 0..11 by year, 12 = 12 years and older
const PHASE_OUT_MONTHS = 24;     // no purchase for this long = model no longer bought
const CACHE_MS = 5 * 60 * 1000;
const MS_PER_YEAR = 365.25 * 864e5;

// ---------------- dates ----------------
const monthKey = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const addMonthsDate = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, Math.min(d.getUTCDate(), 28)));
const toDate = v => { if (!v) return null; const d = v instanceof Date ? v : new Date(v); return Number.isNaN(d.getTime()) ? null : d; };

// Condition of one laptop row (machine, notes, ram, purchase_date, in_repair), optionally at a later date.
function conditionOf(r, at = new Date()) {
  if (r.in_repair || REPAIR_RE.test(`${r.machine || ''} ${r.notes || ''}`)) return 'Under Repair';
  if (stock.describeLaptop(r).faulty) return 'Damaged';
  return gradeAt(r, at);
}
// Age / RAM grade only: client / reservation blockers say nothing about the laptop's condition.
function gradeAt(r, at) {
  const { grade } = gradeLaptop({ purchase_date: r.purchase_date, notes: '', cf: { 'RAM Size (GB)': r.ram }, stock_site: null }, at);
  return GRADE_CONDITION[grade] || 'Poor';
}

// ---------------- classification (pure) ----------------
// One record per register row with everything the counts and predictions need.
function classifyLaptops(rows, { cfg, draftIds = new Set(), today }) {
  const siteCity = new Map();
  for (const [city, sites] of Object.entries(cfg.cities)) for (const s of sites) if (!siteCity.has(s)) siteCity.set(s, city);
  return rows.map(r => {
    const inStock = !r.assigned;
    const site = inStock && r.stock_site && !r.stock_site.startsWith('_') ? r.stock_site : stock.siteOf(r.location_name);
    const location = siteCity.get(site) || site || NOT_RECORDED;
    let available = false, reason = null;
    if (inStock) {
      const u = planning.describeStockUnit({ ...r, category: 'Laptop' }, today);
      if (u.usable && draftIds.has(r.id)) reason = DRAFTED;
      else if (u.usable) available = true;
      else reason = u.reason;
    }
    const brand = r.brand || NOT_RECORDED, model = r.model || NOT_RECORDED;
    const condition = conditionOf(r);
    return { id: r.id, location, planned: !!cfg.cities[location], sites: cfg.cities[location] || (site ? [site] : []),
      brand, model, model_key: `${brand}|${model}`, condition, fixed: condition === 'Damaged' || condition === 'Under Repair',
      inStock, available, reason, warranty: r.warranty || null, inWarranty: !!r.warranty && r.warranty >= today,
      purchase_date: toDate(r.purchase_date), ram: r.ram };
  });
}

// Counts per location x brand x model x condition x state (pure).
// groups: [location, brand, model, condition, inStock, available, inWarranty, reason, units]
// as indexes into dims (reason -1 = none).
function groupInventory(units) {
  const dims = { locations: [], brands: [], models: [], conditions: CONDITIONS.slice(), reasons: [] };
  const seen = { locations: new Map(), brands: new Map(), models: new Map(), reasons: new Map() };
  const index = (name, key, make) => {
    if (!seen[name].has(key)) { seen[name].set(key, dims[name].length); dims[name].push(make()); }
    return seen[name].get(key);
  };
  const counts = new Map();
  for (const u of units) {
    const li = index('locations', u.location, () => ({ key: u.location, planned: u.planned, sites: u.sites }));
    const bi = index('brands', u.brand, () => u.brand);
    const mi = index('models', u.model_key, () => ({ key: u.model_key, name: u.model, brand: bi }));
    const ri = u.reason ? index('reasons', u.reason, () => u.reason) : -1;
    const k = [li, bi, mi, CONDITIONS.indexOf(u.condition), u.inStock ? 1 : 0, u.available ? 1 : 0, u.inWarranty ? 1 : 0, ri].join(',');
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return { dims, groups: [...counts.entries()].map(([k, n]) => [...k.split(',').map(Number), n]) };
}

const buildInventory = (rows, ctx) => groupInventory(classifyLaptops(rows, ctx));

// The laptop part of an Asset Planning plan, per city (pure).
function laptopPlan(plan) {
  const isLaptop = item => /^laptop\|/i.test(item);
  const byCity = new Map();
  for (const p of plan.positions.filter(x => isLaptop(x.item))) {
    const c = byCity.get(p.city) || { city: p.city, planned: p.mapped, joiners: 0, demand: 0, buffer: 0, available: 0, transfer_in: 0,
      transfer_out: 0, purchase: 0, first_short_month: null, demand_by_month: plan.months.map(() => 0) };
    c.joiners = Math.max(c.joiners, p.joiners);   // every segment carries the city's joiners
    c.demand += p.demand; c.buffer += p.buffer; c.available += p.available;
    c.transfer_in += p.transfer_in; c.transfer_out += p.transfer_out; c.purchase += p.purchase;
    if (p.first_short_month && (!c.first_short_month || p.first_short_month < c.first_short_month)) c.first_short_month = p.first_short_month;
    p.demand_by_month.forEach((n, i) => { c.demand_by_month[i] += n; });
    byCity.set(p.city, c);
  }
  const overstockMonths = plan.config ? plan.config.overstock_months : 6;
  const cities = [...byCity.values()].map(c => {
    const cover = c.demand > 0 && plan.months.length ? Math.round((c.available / (c.demand / plan.months.length)) * 10) / 10 : null;
    // Excess: more cover than the plan's overstock threshold (or stock with no joiners at all).
    const excess = c.available > 0 && (cover === null || cover > overstockMonths);
    return { ...c, cover_months: cover, shortfall: Math.max(0, c.demand + c.buffer - c.available),
      spare: Math.max(0, c.available - c.demand - c.buffer - c.transfer_out),
      status: c.purchase > 0 ? 'shortage' : c.transfer_in > 0 ? 'transfer' : excess ? 'excess' : c.demand > 0 ? 'covered' : 'no_demand' };
  }).sort((a, b) => b.demand - a.demand || b.available - a.available);
  const priced = plan.positions.find(p => p.item === 'Laptop|standard' && p.unit_price) || plan.positions.find(p => isLaptop(p.item) && p.unit_price);
  const price = item => (plan.positions.find(p => p.item === item && p.unit_price) || {}).unit_price || null;
  return {
    months: plan.months, period_label: plan.period && plan.period.label, horizon_months: plan.config ? plan.config.horizon_months : plan.months.length,
    safety_stock_pct: plan.config ? plan.config.safety_stock_pct : null, overstock_months: plan.config ? plan.config.overstock_months : null,
    lead_time_days: plan.config ? plan.config.lead_time_days : null,
    unit_price: priced ? priced.unit_price : null, price_basis: priced ? priced.price_basis : null,
    cities,
    transfers: plan.transfers.filter(t => isLaptop(t.item)).map(t => ({ label: t.label, from_city: t.from_city, from_site: t.from_site, to_city: t.to_city,
      qty: t.qty, needed_by: t.needed_by, saving: price(t.item) ? t.qty * price(t.item) : null })),
    purchases: plan.purchases.filter(b => isLaptop(b.item)).map(b => ({ label: b.label, city: b.city, qty: b.qty, shortage_units: b.shortage_units,
      buffer_units: b.buffer_units, need_month: b.need_month, order_by: b.order_by, urgent: b.urgent, unit_price: b.unit_price, cost: b.cost })),
    outside: (plan.outside || []).filter(o => /^laptop$/i.test(o.category)).map(o => ({ site: o.site, units: o.units })),
    has_forecast: plan.months.length > 0
  };
}

// ---------------- predictions (pure) ----------------
// Retirement by age, learned from the register. The register has no retirement dates, so each
// laptop says only "retired" or "still active" at its age today. A log-logistic lifetime curve
// F(age) = share retired by that age = 1 / (1 + (age / median) ^ -shape) is fitted to that
// (maximum likelihood over half-year age bins; few laptops go early, most after some years), then
// P(retired within the next 12 months | active at age a) = (F(a + 1) - F(a)) / (1 - F(a)).
// This is the age pattern across many laptops, not a forecast of any one laptop.
const logistic = (a, fit) => (a <= 0 ? 0 : 1 / (1 + Math.pow(a / fit.median_age, -fit.shape)));
function retirementCurve(activeDates, retiredDates, today) {
  const BIN = 0.5, MAX = 15;
  const bins = new Map();
  const put = (d, retired) => {
    if (!d) return;
    const age = Math.min(MAX, Math.max(0, (today - d) / MS_PER_YEAR));
    const k = Math.floor(age / BIN);
    const b = bins.get(k) || { age: 0, n: 0, retired: 0 };
    b.age += age; b.n++; if (retired) b.retired++;
    bins.set(k, b);
  };
  for (const d of activeDates) put(d, false);
  for (const d of retiredDates) put(d, true);
  const pts = [...bins.values()].map(b => ({ age: b.age / b.n, n: b.n, share: b.retired / b.n }));
  const total = pts.reduce((s, p) => s + p.n, 0);
  if (!total || !pts.some(p => p.share > 0)) return { fit: null, laptops: total, ages: [] };
  let best = null;
  for (let m = 1; m <= 15; m += 0.05) {
    for (let k = 0.5; k <= 15; k += 0.1) {
      let ll = 0;
      for (const p of pts) {
        const F = Math.min(1 - 1e-9, Math.max(1e-9, logistic(p.age, { median_age: m, shape: k })));
        ll += p.n * (p.share * Math.log(F) + (1 - p.share) * Math.log(1 - F));
      }
      if (!best || ll > best.ll) best = { ll, median_age: m, shape: k };
    }
  }
  const fit = { median_age: Math.round(best.median_age * 100) / 100, shape: Math.round(best.shape * 100) / 100 };
  // Per whole year of age: observed share retired vs the fitted curve, and the 12-month probability.
  const ages = Array.from({ length: MAX_AGE + 1 }, (_, age) => {
    const ps = pts.filter(p => (age < MAX_AGE ? Math.floor(p.age) === age : p.age >= MAX_AGE));
    const n = ps.reduce((s, p) => s + p.n, 0), retired = ps.reduce((s, p) => s + p.share * p.n, 0);
    return { age, laptops: n, retired_share: n ? Math.round(retired / n * 1000) / 1000 : null,
      fitted_share: Math.round(logistic(age + 0.5, fit) * 1000) / 1000, next_12_months: Math.round(retireProb(age, 12, fit) * 1000) / 1000 };
  });
  return { fit, laptops: total, retired: retiredDates.filter(Boolean).length, ages };
}
// P(retired within `months` months | still active at `age` years).
function retireProb(age, months, fit) {
  const f0 = logistic(age, fit), f1 = logistic(age + months / 12, fit);
  return f0 >= 1 ? 1 : Math.max(0, (f1 - f0) / (1 - f0));
}

// Expected retirements in each of the next `months` months for one laptop aged `age` years.
function retirementByMonth(age, curve, months = OUTLOOK_MONTHS) {
  if (!curve.fit) return Array.from({ length: months }, () => 0);
  const out = [];
  let prev = 0;
  for (let m = 1; m <= months; m++) { const p = retireProb(age, m, curve.fit); out.push(p - prev); prev = p; }
  return out;
}

function parseFilters(q = {}) {
  const list = v => (v === undefined || v === null || v === '' ? [] : [].concat(v)).map(x => String(x).trim()).filter(Boolean).slice(0, 1000);
  return { location: list(q.location), brand: list(q.brand), model: list(q.model), condition: list(q.condition).filter(c => CONDITIONS.includes(c)) };
}

function selectionLabel(f) {
  const models = f.model.map(k => { const [brand, ...rest] = k.split('|'); const name = rest.join('|');
    return name.toLowerCase().startsWith(brand.toLowerCase()) || brand === NOT_RECORDED ? name : `${brand} ${name}`; });
  const part = (list, noun) => (list.length <= 2 ? list.join(', ') : `${list.length} ${noun}`);
  const what = models.length ? part(models, 'models') : f.brand.length ? `${part(f.brand, 'brands')} laptops` : 'All laptops';
  return [what, f.location.length ? `in ${part(f.location, 'locations')}` : '', f.condition.length ? `(${part(f.condition, 'conditions').toLowerCase()})` : '']
    .filter(Boolean).join(' ');
}

// Every prediction for the laptops matching the filters `f`.
// ctx: { plan (laptopPlan), curve (retirementCurve), today (Date, UTC midnight) }
function predictSelection(units, f, { plan, curve, today }) {
  const sets = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.length ? new Set(v) : null]));
  const sel = units.filter(u => (!sets.location || sets.location.has(u.location)) && (!sets.brand || sets.brand.has(u.brand)) &&
    (!sets.model || sets.model.has(u.model_key)) && (!sets.condition || sets.condition.has(u.condition)));
  const inUse = sel.filter(u => !u.inStock), avail = sel.filter(u => u.available);
  const months = Array.from({ length: OUTLOOK_MONTHS + 1 }, (_, m) => { const d = addMonthsDate(today, m); return { key: monthKey(d), label: planning.monthLabel(monthKey(d)), at: d }; });
  const n0 = x => Math.round(x).toLocaleString('en-IN');
  const pct = (a, b) => (b ? Math.round(a * 100 / b) : 0);
  const laptops = n => `${n0(n)} ${Math.round(n) === 1 ? 'laptop' : 'laptops'}`;

  // condition outlook: grade at each future month (damaged / in repair stay as they are)
  const outlook = Object.fromEntries(CONDITIONS.map(c => [c, months.map(() => 0)]));
  const turningPoor = months.map(() => 0); // in use, not poor / damaged / in repair now, first poor in month m
  for (const u of sel) {
    let wasPoor = u.condition === 'Poor';
    months.forEach((mo, m) => {
      const c = u.fixed ? u.condition : m === 0 ? u.condition : gradeAt(u, mo.at);
      outlook[c][m]++;
      if (!u.inStock && !u.fixed && !wasPoor && c === 'Poor') { turningPoor[m]++; wasPoor = true; }
    });
  }

  // warranty expiry: still-covered laptops whose recorded warranty ends in each month
  const iso = d => d.toISOString().slice(0, 10);
  const todayIso = iso(today);
  const wMonths = months.slice(0, OUTLOOK_MONTHS);
  const warranty = { months: wMonths.map(m => ({ key: m.key, label: m.label })), in_use: wMonths.map(() => 0), available: wMonths.map(() => 0), other_stock: wMonths.map(() => 0) };
  for (const u of sel) {
    if (!u.warranty || u.warranty < todayIso) continue;
    const i = wMonths.findIndex(m => u.warranty.slice(0, 7) === m.key);
    if (i < 0) continue;
    (u.inStock ? (u.available ? warranty.available : warranty.other_stock) : warranty.in_use)[i]++;
  }
  const sum = a => a.reduce((s, x) => s + x, 0);
  warranty.ending_12 = sum(warranty.in_use) + sum(warranty.available) + sum(warranty.other_stock);
  warranty.ended_in_use = inUse.filter(u => !u.inWarranty).length;
  const wPeak = warranty.months.map((m, i) => ({ m, n: warranty.in_use[i] + warranty.available[i] + warranty.other_stock[i] })).sort((a, b) => b.n - a.n)[0];

  // retirement outlook
  const retireByMonth = wMonths.map(() => 0);
  let dated = 0;
  for (const u of sel) {
    if (!u.purchase_date) continue;
    dated++;
    retirementByMonth((today - u.purchase_date) / MS_PER_YEAR, curve).forEach((r, i) => { retireByMonth[i] += r; });
  }
  const retire12 = sum(retireByMonth);

  // age and purchase history (active laptops)
  const ages = sel.filter(u => u.purchase_date).map(u => (today - u.purchase_date) / MS_PER_YEAR);
  const AGE_BANDS = [[0, 1, '< 1 yr'], [1, 2, '1–2 yrs'], [2, 3, '2–3 yrs'], [3, 4, '3–4 yrs'], [4, 5, '4–5 yrs'], [5, 6, '5–6 yrs'], [6, 8, '6–8 yrs'], [8, Infinity, '8+ yrs']];
  const byYear = new Map();
  let last = null, first = null;
  for (const u of sel) {
    if (!u.purchase_date) continue;
    const y = u.purchase_date.getUTCFullYear();
    byYear.set(y, (byYear.get(y) || 0) + 1);
    if (!last || u.purchase_date > last) last = u.purchase_date;
    if (!first || u.purchase_date < first) first = u.purchase_date;
  }
  const monthsSinceLast = last ? (today.getUTCFullYear() - last.getUTCFullYear()) * 12 + today.getUTCMonth() - last.getUTCMonth() : null;
  const bought12 = sel.filter(u => u.purchase_date && today - u.purchase_date <= MS_PER_YEAR).length;

  // stock outlook per city: selected available laptops, minus warranty expiry, against joiner demand
  const planMonths = plan.months || [];
  const cityNames = [...new Set([...plan.cities.map(c => c.city), ...avail.map(u => u.location)])]
    .filter(c => !sets.location || sets.location.has(c));
  const stockOutlook = cityNames.map(city => {
    const pc = plan.cities.find(c => c.city === city) || { demand_by_month: planMonths.map(() => 0), demand: 0, buffer: 0 };
    // Joiners each month get the laptops whose warranty ends first; what is still on the shelf when
    // its warranty ends in that month is lost to stock.
    let shelf = avail.filter(u => u.location === city).map(u => u.warranty || '9999').sort();
    const start = shelf.length;
    let runsOut = null, lost = 0;
    const rows = planMonths.map((m, i) => {
      const need = pc.demand_by_month[i] || 0, covered = Math.min(shelf.length, need);
      shelf = shelf.slice(covered);
      const loss = shelf.filter(w => w.slice(0, 7) <= m.key).length;
      shelf = shelf.slice(loss); lost += loss;
      if (need > covered && !runsOut) runsOut = m.key;
      return { month: m.key, warranty_loss: loss, demand: need, covered, short: need - covered, closing: shelf.length };
    });
    return { city, planned: !!pc.planned, available: start, warranty_loss: lost, demand: pc.demand, buffer: pc.buffer,
      covered: sum(rows.map(r => r.covered)), short: sum(rows.map(r => r.short)), left: shelf.length, runs_out: runsOut, months: rows };
  }).filter(c => c.available || c.demand).sort((a, b) => b.short - a.short || b.demand - a.demand || b.available - a.available);

  // replacement need (in use)
  const backlog = inUse.filter(u => u.condition !== 'Good' && u.condition !== 'Average');
  const turning12 = sum(turningPoor);
  const replacement = {
    backlog: backlog.length, backlog_poor: backlog.filter(u => u.condition === 'Poor').length,
    backlog_damaged: backlog.filter(u => u.condition === 'Damaged').length, backlog_repair: backlog.filter(u => u.condition === 'Under Repair').length,
    turning_poor_12: turning12, turning_poor_by_month: turningPoor.slice(1),
    needed_12: backlog.length + turning12, unit_price: plan.unit_price || null, price_basis: plan.price_basis || null,
    cost_12: plan.unit_price ? (backlog.length + turning12) * plan.unit_price : null,
    expected_retirements_12: Math.round(retire12)
  };

  // plain-language predictions
  const insights = [];
  const add = (severity, title, detail) => insights.push({ severity, title, detail });
  const lbl = selectionLabel(f);
  if (!sel.length) add('info', `No laptops match: ${lbl}`, 'Change the filters to see predictions.');
  else {
    const poorNow = outlook.Poor[0], poor12 = outlook.Poor[OUTLOOK_MONTHS];
    if (turning12) {
      const firstM = turningPoor.findIndex((x, i) => i > 0 && x > 0);
      add(turning12 >= Math.max(5, inUse.length * 0.1) ? 'high' : 'medium', `${laptops(turning12)} in use will turn Poor within 12 months`,
        `They pass 6 years from purchase, where the register grade becomes Poor. Poor laptops in this selection go from ${n0(poorNow)} (${pct(poorNow, sel.length)}%) now to ${n0(poor12)} (${pct(poor12, sel.length)}%) by ${months[OUTLOOK_MONTHS].label}; the first ones from ${months[firstM].label}.`);
    } else add('ok', 'No laptop in use turns Poor in the next 12 months', `Poor laptops stay at ${n0(poorNow)} (${pct(poorNow, sel.length)}%) of this selection.`);
    if (replacement.needed_12) {
      add(replacement.backlog >= 5 ? 'high' : 'medium', `About ${n0(replacement.needed_12)} replacement ${replacement.needed_12 === 1 ? 'laptop' : 'laptops'} needed over the next 12 months`,
        `${n0(replacement.backlog)} in use are poor, damaged or in repair today and ${n0(turning12)} more turn poor` +
        (replacement.cost_12 ? `; at ${plan.price_basis ? 'the register median of ' : ''}₹${n0(plan.unit_price)} each that is about ₹${n0(replacement.cost_12)}.` : '; no purchase price in the register to cost it.'));
    }
    if (warranty.ending_12) {
      add(sum(warranty.available) ? 'medium' : 'info', `${laptops(warranty.ending_12)} ${warranty.ending_12 === 1 ? 'goes' : 'go'} out of warranty in the next 12 months`,
        `${n0(sum(warranty.in_use))} in use, ${n0(sum(warranty.available))} of the stock available to issue (it stops counting as available) and ${n0(sum(warranty.other_stock))} other stock. ` +
        `Busiest month: ${wPeak.m.label} (${n0(wPeak.n)}). ${n0(warranty.ended_in_use)} laptops in use are already out of warranty.`);
    }
    if (retire12 >= 0.5 && curve.fit) {
      add('info', `About ${n0(retire12)} of these laptops are likely to be retired in the next 12 months`,
        `Half of all laptops in the register are retired by about ${curve.fit.median_age.toFixed(1)} years of age; these average ${ages.length ? (sum(ages) / ages.length).toFixed(1) : '—'} years` +
        (dated < sel.length ? ` (${n0(sel.length - dated)} without a purchase date are not counted)` : '') + '.');
    }
    const demandTotal = sum(stockOutlook.map(c => c.demand));
    const short = stockOutlook.filter(c => c.short > 0);
    const filtered = f.brand.length || f.model.length || f.condition.length;
    if (planMonths.length && demandTotal && !avail.length) {
      add(filtered ? 'info' : 'high', 'None of these laptops can be issued to joiners',
        `0 available to issue; the ${n0(demandTotal)} laptops needed for joiners by ${planMonths[planMonths.length - 1].label} have to come from other models or stock.`);
    } else if (planMonths.length && short.length) {
      const list = short.slice(0, 4).map(c => `${c.city} short by ${n0(c.short)} from ${planning.monthLabel(c.runs_out)} (${n0(c.available)} available, ${n0(c.warranty_loss)} lose warranty, ${n0(c.demand)} needed)`);
      add('high', filtered ? 'If only these laptops are issued, stock runs out' : 'Available stock runs out before transfers and purchases',
        list.join('; ') + (short.length > 4 ? `; and ${short.length - 4} more locations` : '') + '.');
    } else if (planMonths.length && demandTotal) {
      add('ok', filtered ? 'These laptops alone cover the planned joiners' : 'Available stock covers the planned joiners',
        `Through ${planMonths[planMonths.length - 1].label}, after ${n0(sum(stockOutlook.map(c => c.warranty_loss)))} laptops lose warranty.`);
    }
    if (last) {
      const lastTxt = `Last purchase ${planning.monthLabel(monthKey(last))}; first ${planning.monthLabel(monthKey(first))}.`;
      if (monthsSinceLast > PHASE_OUT_MONTHS) add('medium', 'No longer being bought', `Last purchase ${planning.monthLabel(monthKey(last))} (${Math.floor(monthsSinceLast / 12)} years ago). Replace these laptops with a current model rather than buying more of them.`);
      else if (bought12) add('info', `Still being bought: ${n0(bought12)} in the last 12 months`, lastTxt);
      else add('info', `Last bought ${monthsSinceLast} months ago`, lastTxt);
    }
  }

  return {
    label: lbl, filters: f,
    summary: { total: sel.length, assigned: inUse.length, in_stock: sel.length - inUse.length, available: avail.length,
      avg_age: ages.length ? Math.round(sum(ages) / ages.length * 10) / 10 : null, no_purchase_date: sel.length - dated },
    condition_outlook: { months: months.map(m => ({ key: m.key, label: m.label })), series: outlook },
    warranty, retirement: { by_month: retireByMonth.map(x => Math.round(x * 10) / 10), expected_12: Math.round(retire12 * 10) / 10, curve },
    age: { bands: AGE_BANDS.map(([lo, hi, label]) => ({ label, n: ages.filter(a => a >= lo && a < hi).length })) },
    purchases: { by_year: [...byYear.entries()].sort((a, b) => a[0] - b[0]).map(([year, n]) => ({ year, n })),
      first: first ? monthKey(first) : null, last: last ? monthKey(last) : null, months_since_last: monthsSinceLast, last_12: bought12,
      phased_out: monthsSinceLast !== null && monthsSinceLast > PHASE_OUT_MONTHS },
    stock_outlook: { months: planMonths, cities: stockOutlook },
    replacement, insights
  };
}

// ---------------- data (cached) ----------------
let cache = null, loading = null;

async function load(today) {
  const plan = await planning.getPlan(today);
  // Drafts count as spoken for exactly as in the plan: joiners before its first month.
  const planStart = plan.months.length ? plan.months[0].key : planning.monthKeyOf(today);
  const [rows, drafts, retired] = await Promise.all([
    db.query(
      `SELECT a.id, (a.assigned_to IS NOT NULL) AS assigned, a.model_number, a.stock_site, a.purchase_date,
              m.name AS brand, COALESCE(NULLIF(btrim(am.name), ''), NULLIF(btrim(a.model_number), '')) AS model,
              l.name AS location_name, ${stock.LAPTOP_COLUMNS},
              EXISTS (SELECT 1 FROM asset_maintenance mt WHERE mt.asset_id = a.id AND mt.deleted_at IS NULL
                         AND mt.maintenance_type = 'repair' AND mt.status IN ('open', 'in_progress')) AS in_repair
         FROM assets a JOIN asset_categories c ON c.id = a.category_id
         LEFT JOIN manufacturers m ON m.id = a.manufacturer_id
         LEFT JOIN asset_models am ON am.id = a.asset_model_id
         LEFT JOIN locations l ON l.id = a.location_id
        WHERE a.deleted_at IS NULL AND c.name ~* '^laptop$' AND a.status IN ('available', 'assigned')`),
    db.query(
      `SELECT nj.draft_laptop_asset_id AS asset_id FROM new_joinees nj
        WHERE nj.allocation_status = 'draft' AND nj.draft_laptop_asset_id IS NOT NULL AND nj.date_of_joining < $1::date`,
      [`${planStart}-01`]),
    // Retired laptops: only their purchase dates, for the retirement-by-age pattern.
    db.query(
      `SELECT a.purchase_date FROM assets a JOIN asset_categories c ON c.id = a.category_id
        WHERE a.deleted_at IS NULL AND c.name ~* '^laptop$' AND a.status NOT IN ('available', 'assigned') AND a.purchase_date IS NOT NULL`)
  ]);
  const units = classifyLaptops(rows, { cfg: plan.config, draftIds: new Set(drafts.map(d => d.asset_id)),
    today: planning.isoDate(today) });
  // Faulty, under-repair and repaired laptops (Faulty & Repairs) are not available for joiners.
  const conditioned = await require('./repairs/repo').heldIds();
  for (const u of units) if (u.available && conditioned.has(u.id)) Object.assign(u, { available: false, reason: 'Faulty, under repair or repaired' });
  return {
    at: Date.now(), day: planning.isoDate(today), today, units,
    plan: laptopPlan(plan),
    curve: retirementCurve(units.map(u => u.purchase_date), retired.map(r => toDate(r.purchase_date)), today),
    source: { last_import_at: plan.source && plan.source.last_import_at, laptops: rows.length, retired: retired.length }
  };
}

// The classified register, reused for 5 minutes (each filter change asks for new predictions).
async function data({ refresh = false } = {}) {
  const today = planning.todayUtc();
  if (!refresh && cache && cache.day === planning.isoDate(today) && Date.now() - cache.at < CACHE_MS) return cache;
  if (!loading) loading = load(today).then(d => { cache = d; return d; }).finally(() => { loading = null; });
  return loading;
}

// Forget the cached register (e.g. a joiner's date of joining changed the demand).
function invalidate() { cache = null; }

async function getLaptopInventory({ refresh = false } = {}) {
  const d = await data({ refresh });
  return { ...groupInventory(d.units), plan: d.plan, replacement_rule: REPLACEMENT_RULE,
    source: d.source, generated_at: new Date(d.at).toISOString() };
}

async function predictLaptops(query = {}, { refresh = false } = {}) {
  const d = await data({ refresh });
  return { ...predictSelection(d.units, parseFilters(query), { plan: d.plan, curve: d.curve, today: d.today }), generated_at: new Date(d.at).toISOString() };
}

module.exports = {
  CONDITIONS, REPLACEMENT_RULE, conditionOf, classifyLaptops, groupInventory, buildInventory, laptopPlan,
  retirementCurve, retirementByMonth, parseFilters, selectionLabel, predictSelection, getLaptopInventory, predictLaptops, invalidate
};
