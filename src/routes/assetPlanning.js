// Predictive Asset Planning: staffing forecast -> predicted asset demand vs. live stock,
// with transfer / purchase recommendations. Recommendations only - nothing here changes assets.
// Viewing needs assets.view; changing the forecast or the assumptions needs assets.checkout
// (the same permission the New Joinee import uses). The plan spans every
// site, so location-scoped roles are excluded.
const express = require('express');
const multer = require('multer');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const authz = require('../services/authorizationService');
const audit = require('../services/auditService');
const planning = require('../services/assetPlanningService');
const extras = require('../services/planningExtrasService');
const laptopInventory = require('../services/laptopInventoryService');
const { ALLOCATION_RULES } = require('../services/newJoineeService');
const { sendWorkbook } = require('../core/excelExport');
const { hamsUrl, HttpError } = require('../core/helpers');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const globalOnly = (req, res, next) => currentUser(req)
  .then(u => authz.locationScopeFor(u))
  .then(scope => {
    if (!scope.global) throw new HttpError('Asset Planning covers all locations and is not available to location-scoped roles.', 403);
    next();
  }, next).catch(next);

const view = [authRequired, perm('assets.view'), mod('assets'), globalOnly];
const edit = [authRequired, perm('assets.checkout'), mod('assets'), globalOnly];

// Optional ?quarter=2026-Q4: plan that quarter only (otherwise the next horizon_months).
const quarterParam = req => (/^\d{4}-Q[1-4]$/.test(String(req.query.quarter || '')) ? String(req.query.quarter) : null);

router.get('/planning', ...view, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const [categories, sites] = await Promise.all([planning.categoryOptions(), planning.siteOptions()]);
    res.renderPage('planning/index', { hamsUrl, canEdit: await authz.can('assets.checkout', user), categories, sites,
      designations: Object.keys(ALLOCATION_RULES) });
  } catch (err) { next(err); }
});

router.get('/planning/api/plan', ...view, async (req, res, next) => {
  try { res.json(await planning.getPlan(undefined, { quarter: quarterParam(req) })); } catch (err) { next(err); }
});

// Laptop Inventory tab: laptop counts by location / brand / model / condition + the laptop plan.
// ?refresh=1 re-reads the register (otherwise it is reused for a few minutes).
router.get('/planning/api/laptop-predictions', ...view, async (req, res, next) => {
  try { res.json(await laptopInventory.getLaptopInventory({ refresh: req.query.refresh === '1' })); } catch (err) { next(err); }
});

// Predictions for the laptops matching ?location[]=&brand[]=&model[]=&condition[]= (none = all).
router.get('/planning/api/laptop-predictions/predict', ...view, async (req, res, next) => {
  try { res.json(await laptopInventory.predictLaptops(req.query)); } catch (err) { next(err); }
});

// What-if: the same plan with changed headcount / safety stock / lead time. Nothing is saved.
router.post('/planning/api/scenario', ...view, csrfProtect, async (req, res, next) => {
  try {
    const sc = (req.body && req.body.scenario) || {};
    const plan = await planning.getPlan(undefined, { quarter: quarterParam(req), scenario: sc });
    res.json({ summary: plan.summary, purchases: plan.purchases.length, transfers: plan.transfers.length });
  } catch (err) { next(err); }
});

// ---- budgets (shared, overall + per location)
router.get('/planning/api/budgets', ...view, async (req, res, next) => {
  try { res.json(await extras.getBudgets()); } catch (err) { next(err); }
});
router.post('/planning/api/budgets', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const b = await extras.saveBudgets((req.body && req.body.budgets) || {}, user);
    await audit.log(user.id, 'planning.budgets', 'Asset planning budgets updated');
    res.json({ ok: true, budgets: b });
  } catch (err) { next(err); }
});

// ---- snapshots / history
router.get('/planning/api/snapshots', ...view, async (req, res, next) => {
  try { res.json({ rows: await extras.listSnapshots() }); } catch (err) { next(err); }
});
router.post('/planning/api/snapshots', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const id = await extras.takeSnapshot({ user, kind: 'manual', label: req.body && req.body.label });
    await audit.log(user.id, 'planning.snapshot', 'Asset planning snapshot saved');
    res.json({ ok: true, id });
  } catch (err) { next(err); }
});
router.post('/planning/api/snapshots/:id/delete', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    await extras.deleteSnapshot(req.params.id);
    await audit.log(user.id, 'planning.snapshot', `Asset planning snapshot ${req.params.id} deleted`);
    res.json({ ok: true });
  } catch (err) { next(err); }
});
router.get('/planning/api/compare', ...view, async (req, res, next) => {
  try {
    const ok = v => v === 'current' || /^\d+$/.test(String(v || ''));
    if (!ok(req.query.from) || !ok(req.query.to)) throw new HttpError('Pick two snapshots to compare.', 422);
    res.json(await extras.compare(req.query.from, req.query.to));
  } catch (err) { next(err); }
});

router.get('/planning/api/laptops', ...view, async (req, res, next) => {
  try { res.json(await planning.laptopOverview()); } catch (err) { next(err); }
});

router.get('/planning/api/forecast', ...view, async (req, res, next) => {
  try { res.json({ rows: await planning.listForecast() }); } catch (err) { next(err); }
});

router.post('/planning/api/forecast', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const body = req.body || {};
    const result = await planning.saveForecast(Array.isArray(body.rows) ? body.rows : [], user, {
      source: body.source === 'upload' ? 'upload' : 'manual',
      clearMonths: Array.isArray(body.clear_months) ? body.clear_months.slice(0, 36) : []
    });
    await audit.log(user.id, 'planning.forecast', `Staffing forecast saved: ${result.joiners} joiners over ${result.months.join(', ')}`);
    res.json({ ok: true, ...result });
  } catch (err) { next(err); }
});

// Reads an uploaded staffing sheet into rows for the editor. Nothing is saved until the user saves.
router.post('/planning/api/forecast/parse', ...edit, upload.single('file'), csrfProtect, async (req, res, next) => {
  try {
    if (!req.file || !/\.(xlsx|csv)$/i.test(req.file.originalname)) throw new HttpError('Upload the staffing forecast as .xlsx or .csv.', 422);
    res.json(await planning.parseForecastFile(req.file.buffer, req.file.originalname));
  } catch (err) { next(err); }
});

router.post('/planning/api/config', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const cfg = await planning.saveConfig((req.body && req.body.config) || {}, user);
    await audit.log(user.id, 'planning.assumptions', 'Asset planning assumptions updated');
    res.json({ ok: true, config: cfg });
  } catch (err) { next(err); }
});

router.post('/planning/api/config/reset', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    res.json({ ok: true, config: await planning.saveConfig(planning.DEFAULT_CONFIG, user) });
  } catch (err) { next(err); }
});

// The whole plan as an Excel workbook for management / procurement.
router.get('/planning/export', ...view, async (req, res, next) => {
  try {
    const [p, lap] = await Promise.all([planning.getPlan(undefined, { quarter: quarterParam(req) }), planning.laptopOverview()]);
    const mLabel = k => (p.months.find(m => m.key === k) || { label: k || '' }).label;
    const kindLabel = { actual: 'Actual', predicted: 'Predicted', input: 'Forecast input', assumption: 'Assumption' };
    const S = p.summary;
    // Cash out by month (purchases in the order-by month, transfers when needed) and the urgent-order alerts.
    const perUnit = p.config.transfer_cost_per_unit || 0, byMonth = {};
    const slot = k => byMonth[k] || (byMonth[k] = { month: k, purchase: 0, transfer: 0 });
    for (const b of p.purchases) if (b.cost) slot(String(b.order_by || b.need_month || '').slice(0, 7)).purchase += b.cost;
    for (const t of p.transfers) if (t.needed_by) slot(String(t.needed_by).slice(0, 7)).transfer += t.qty * perUnit;
    let cum = 0;
    const budgetRows = Object.keys(byMonth).filter(Boolean).sort().map(k => {
      const r = byMonth[k]; r.total = r.purchase + r.transfer; cum += r.total;
      return { ...r, month: mLabel(k), purchase: Math.round(r.purchase), transfer: Math.round(r.transfer), total: Math.round(r.total), cum: Math.round(cum) };
    });
    const alertRows = p.purchases.filter(b => b.qty && b.urgent).map(b => ({ sev: 'Critical', city: b.city,
      title: `Order now: ${b.qty} x ${b.label} for ${b.city}`, detail: `${b.stock_runs_out ? 'Stock runs out in ' + mLabel(b.stock_runs_out) + '. ' : ''}Order by ${b.order_by}.` }));
    for (const w of p.warranty_expiring || []) alertRows.push({ sev: w.within_30 ? 'High' : 'Info', city: w.city,
      title: `${w.within_90} usable ${w.category}(s) lose warranty within 90 days`, detail: `${w.within_30} within 30 days, ${w.within_60} within 60 days. First ends ${w.earliest}.` });
    await sendWorkbook(res, `Asset_Plan_${p.period.type === 'quarter' ? p.period.key + '_' : ''}${p.today}`, [
      { name: 'Summary', columns: [{ header: 'Measure', key: 'k', width: 46 }, { header: 'Value', key: 'v', width: 22 }, { header: 'Type', key: 't', width: 16 }],
        rows: [
          { k: 'Plan period', v: p.period.label, t: 'Assumption' },
          { k: 'Plan months', v: p.months.map(m => m.label).join(', '), t: 'Forecast input' },
          { k: 'Projected joiners', v: S.joiners, t: 'Forecast input' },
          { k: 'Predicted assets needed', v: S.predicted_units, t: 'Predicted' },
          { k: 'Safety stock units', v: S.buffer_units, t: 'Assumption' },
          { k: 'Usable stock in planned cities', v: S.available_units, t: 'Actual' },
          { k: 'Covered by stock already at the location', v: S.covered_by_stock, t: 'Predicted' },
          { k: 'Units to transfer between cities', v: S.transfer_units, t: 'Predicted' },
          { k: 'Units to purchase', v: S.purchase_units, t: 'Predicted' },
          { k: 'Estimated purchase cost (INR)', v: S.purchase_cost, t: 'Predicted' },
          { k: 'Baseline: buy new for every unit (INR)', v: S.baseline_cost, t: 'Predicted' },
          { k: 'Potential saving (INR)', v: S.savings, t: 'Predicted' },
          { k: 'Spare units after the plan (overstock / idle)', v: S.surplus_units, t: 'Predicted' },
          { k: 'Generated at', v: p.generated_at, t: '' }] },
      { name: 'Forecast', columns: [{ header: 'Month', key: 'month' }, { header: 'Location', key: 'city' }, { header: 'Designation', key: 'designation', width: 24 }, { header: 'Joiners', key: 'headcount' }],
        rows: p.forecast.map(f => ({ ...f, month: mLabel(f.month), designation: f.designation || 'Not specified' })) },
      { name: 'Demand forecast', columns: [{ header: 'Month', key: 'month' }, { header: 'Location', key: 'city' }, { header: 'Asset type', key: 'label', width: 22 },
        { header: 'Joiners', key: 'joiners' }, { header: 'Predicted units', key: 'units' }],
        rows: p.demand.map(d => ({ ...d, month: mLabel(d.month), label: (p.items.find(i => i.key === d.item) || {}).label })) },
      { name: 'Demand vs stock', columns: [{ header: 'Asset type', key: 'label', width: 22 }, { header: 'Location', key: 'city' }, { header: 'Stock sites', key: 'sites', width: 26 },
        { header: 'Usable stock (actual)', key: 'available' }, { header: 'Predicted demand', key: 'demand' }, { header: 'Safety stock', key: 'buffer' },
        { header: 'Net position', key: 'net' }, { header: 'Months of cover', key: 'cover_months' }, { header: 'Status', key: 'status' },
        { header: 'Transfer in', key: 'transfer_in' }, { header: 'Transfer out', key: 'transfer_out' }, { header: 'Purchase', key: 'purchase' },
        { header: 'Unit price (INR)', key: 'unit_price' }, { header: 'Price basis', key: 'price_basis', width: 50 }],
        rows: p.positions.map(x => ({ ...x, sites: x.sites.join(', '), status: x.status.replace('_', ' ') })) },
      { name: 'Transfers', columns: [{ header: 'Asset type', key: 'label', width: 22 }, { header: 'From', key: 'from_city' }, { header: 'From site', key: 'from_site' },
        { header: 'To', key: 'to_city' }, { header: 'Units', key: 'qty' }, { header: 'Needed by', key: 'needed_by' }], rows: p.transfers.map(t => ({ ...t, needed_by: mLabel(t.needed_by) })) },
      { name: 'Purchases', columns: [{ header: 'Asset type', key: 'label', width: 22 }, { header: 'Location', key: 'city' }, { header: 'Units', key: 'qty' },
        { header: 'Shortage units', key: 'shortage_units' }, { header: 'Safety stock units', key: 'buffer_units' }, { header: 'Needed in', key: 'need_month' },
        { header: 'Order by', key: 'order_by' }, { header: 'Unit price (INR)', key: 'unit_price' }, { header: 'Cost (INR)', key: 'cost' }, { header: 'Price basis', key: 'price_basis', width: 50 }],
        rows: p.purchases.map(b => ({ ...b, need_month: mLabel(b.need_month) })) },
      { name: 'Laptop inventory', columns: [{ header: 'Location', key: 'city' }, { header: 'Model', key: 'model', width: 28 }, { header: 'Model type', key: 'family', width: 30 }, { header: 'Where', key: 'kind' },
        { header: 'Total', key: 'total' }, { header: 'Good', key: 'good' }, { header: 'Acceptable', key: 'acceptable' }, { header: 'Old / low spec', key: 'old' },
        { header: 'Ready to issue', key: 'plannable' }, { header: 'Not issuable', key: 'not_issuable' }, { header: 'Warranty ends in 90 days', key: 'expiring_90' }, { header: 'Out of warranty', key: 'out_of_warranty' }],
        rows: lap.rows.map(r => ({ ...r, kind: { stock: 'In stock', deployed: 'With employees', other: 'Other status' }[r.kind] })) },
      { name: 'Budget by month', columns: [{ header: 'Order month', key: 'month' }, { header: 'Purchases (INR)', key: 'purchase' }, { header: 'Transfers (INR)', key: 'transfer' },
        { header: 'Total (INR)', key: 'total' }, { header: 'Cumulative (INR)', key: 'cum' }], rows: budgetRows },
      { name: 'Alerts', columns: [{ header: 'Priority', key: 'sev' }, { header: 'Location', key: 'city' }, { header: 'Alert', key: 'title', width: 70 }, { header: 'Detail', key: 'detail', width: 80 }], rows: alertRows },
      { name: 'Insights', columns: [{ header: 'Severity', key: 'severity' }, { header: 'Type', key: 'category' }, { header: 'Recommendation', key: 'title', width: 70 },
        { header: 'Detail', key: 'detail', width: 80 }, { header: 'Why', key: 'why', width: 90 }, { header: 'Figures used', key: 'facts', width: 90 }],
        rows: p.insights.map(i => ({ ...i, why: i.why.join(' '), facts: i.facts.map(f => `${f.label}: ${f.value} [${kindLabel[f.kind] || f.kind}]`).join('; ') })) },
      { name: 'Assumptions', columns: [{ header: 'Item', key: 'label', width: 40 }, { header: 'Value', key: 'value', width: 100 }, { header: 'Type', key: 'kind' }],
        rows: p.assumptions.map(a => ({ ...a, kind: kindLabel[a.kind] || a.kind })).concat(p.rates.map(r => ({ label: `Assets per joiner: ${r.category} · ${r.city}`, value: `${r.rate} — ${r.basis}`, kind: 'Predicted' }))) }
    ]);
  } catch (err) { next(err); }
});

module.exports = router;
