// Faulty & Repairs (/repairs): the dashboard (counts, filters, plain-English search, AI insights,
// laptops likely to fail, the stock forecast), each asset's condition page (health, fault chance,
// repair-or-scrap advice, the update form, history, lifecycle) and the exports. Who may see and
// change what, and where, is decided in services/repairs/scope.js.
const express = require('express');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const repairs = require('../services/repairs');
const repo = require('../services/repairs/repo');
const { scopeFor, inScope } = require('../services/repairs/scope');
const faults = require('../ai/repairs/faults');
const { sendWorkbook } = require('../core/excelExport');
const { hamsUrl, HttpError } = require('../core/helpers');

const router = express.Router();
const ID = '(\\d{1,9})';
const page = [authRequired, mod('repairs'), perm('repairs.view')];
const ctx = async req => { const user = await currentUser(req); return { user, scope: await scopeFor(user) }; };
const back = (req, res, path, kind, msg) => { req.flash(kind, msg); res.redirect(hamsUrl(path)); };
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const notInstalled = () => new HttpError('Faulty & Repairs is not installed yet: run database/repairs.sql (npm run migrate).', 503);
const day = () => new Date().toISOString().slice(0, 10);

router.get('/repairs', ...page, async (req, res, next) => {
  try {
    if (!(await repo.installed())) throw notInstalled();
    const { scope } = await ctx(req);
    const filters = { status: text(req.query.status, 20), site: text(req.query.site, 60), q: text(req.query.q, 100) };
    const ask = text(req.query.ask, 200).trim();
    const [d, answer] = await Promise.all([repairs.dashboard(scope, filters), ask ? repairs.search(scope, ask) : null]);
    res.renderPage('repairs/index', { d, ask, answer, scope, STATUSES: repairs.STATUSES, CATEGORIES: faults.CATEGORIES });
  } catch (err) { next(err); }
});

// Quick find by asset tag or serial number.
router.get('/repairs/find', ...page, async (req, res, next) => {
  try {
    const { scope } = await ctx(req);
    const code = text(req.query.code, 100).trim();
    if (!code) return res.redirect(hamsUrl('/repairs'));
    const rows = await repairs.loadAssets('(LOWER(a.asset_tag) = LOWER($1) OR LOWER(a.serial_number) = LOWER($1))', [code]);
    const hit = rows.find(a => inScope(scope.view, a.site));
    if (!hit) return back(req, res, '/repairs', 'error', `No asset ${code} at your locations.`);
    res.redirect(hamsUrl(`/repairs/assets/${hit.id}`));
  } catch (err) { next(err); }
});

// The AI's fault tag for remarks as they are typed (the update form shows it).
router.get('/repairs/api/tag', ...page, async (req, res, next) => {
  try {
    const t = await repairs.tagRemarks(text(req.query.text, 1000));
    res.json({ category: t.category, label: t.label, confidence: t.confidence, alternatives: t.alternatives });
  } catch (err) { next(err); }
});

router.get(`/repairs/assets/:id${ID}`, ...page, async (req, res, next) => {
  try {
    if (!(await repo.installed())) throw notInstalled();
    const { scope } = await ctx(req);
    const v = await repairs.assetView(scope, req.params.id);
    res.renderPage('repairs/asset', { ...v, lifecycle: await repairs.lifecycle(v.asset.id), repairJobs: await require('../services/repairs/jobs').forAsset(v.asset.id).catch(() => null), STATUSES: repairs.STATUSES, CATEGORIES: faults.CATEGORIES,
      TRANSITIONS: repairs.TRANSITIONS, ISSUES: await require('../services/repairs/issues').active() });
  } catch (err) { next(err); }
});

router.post(`/repairs/assets/:id${ID}/status`, ...page, csrfProtect, async (req, res, next) => {
  const id = Number(req.params.id);
  try {
    const { user, scope } = await ctx(req);
    const r = await repairs.setStatus(scope, id, req.body, user);
    const S = repairs.STATUSES[r.to];
    let msg = `Marked ${S.label}. Stock Inventory shows it as ${S.stockLabel}.`;
    if (r.to === 'faulty') {
      msg += ` Fault: ${faults.CATEGORIES[r.category] || 'Other'}${r.tag && !req.body.fault_category ? ` (AI, ${Math.round(r.tag.confidence * 100)}% sure)` : ''}.`
        + ` AI advice: ${r.advice.label}. The Asset Management Team has been told.`;
    }
    back(req, res, `/repairs/assets/${id}`, 'success', msg);
  } catch (err) {
    if (err instanceof HttpError && err.status < 500 && err.status !== 404) return back(req, res, `/repairs/assets/${id}`, 'error', err.message);
    next(err);
  }
});

// ---------------- exports ----------------
const HISTORY_COLUMNS = [
  { header: 'Date', key: 'created_at', width: 20, numFmt: 'yyyy-mm-dd hh:mm' }, { header: 'Asset tag', key: 'asset_tag', width: 16 },
  { header: 'Serial', key: 'serial_number', width: 18 }, { header: 'Model', key: 'model_number', width: 24 }, { header: 'Category', key: 'category', width: 14 },
  { header: 'Site', key: 'site', width: 14 }, { header: 'Location', key: 'location_name', width: 22 }, { header: 'From', key: 'from', width: 14 },
  { header: 'To', key: 'to', width: 14 }, { header: 'Fault', key: 'fault', width: 12 }, { header: 'Tagged by', key: 'tagged', width: 12 },
  { header: 'Remarks', key: 'remarks', width: 45 }, { header: 'Repair cost', key: 'repair_cost', width: 12, numFmt: '#,##0' },
  { header: 'Vendor', key: 'vendor', width: 20 }, { header: 'AI advice', key: 'advice', width: 40 }, { header: 'Updated by', key: 'updated_by', width: 20 },
  { header: 'Recorded from', key: 'source', width: 14 }];
const ASSET_COLUMNS = [
  { header: 'Asset tag', key: 'asset_tag', width: 16 }, { header: 'Serial', key: 'serial_number', width: 18 }, { header: 'Model', key: 'model_number', width: 24 },
  { header: 'Vendor', key: 'vendor', width: 20 }, { header: 'Site', key: 'site', width: 14 }, { header: 'Condition', key: 'condition', width: 14 },
  { header: 'Health', key: 'health', width: 9 }, { header: 'Band', key: 'band', width: 9 }, { header: 'Repairs', key: 'repairs', width: 9 },
  { header: 'Last repair', key: 'last_repair_at', width: 13 }, { header: 'Faults', key: 'faults', width: 9 }, { header: 'Last fault', key: 'last_fault_at', width: 13 },
  { header: 'Fault chance (90 days)', key: 'chance', width: 14, numFmt: '0%' }, { header: 'Assigned to', key: 'assigned_name', width: 20 }];
const LIFECYCLE_COLUMNS = [
  { header: 'Asset tag', key: 'asset_tag', width: 16 }, { header: 'Date', key: 'at', width: 20, numFmt: 'yyyy-mm-dd hh:mm' }, { header: 'Stage', key: 'stage', width: 16 },
  { header: 'Detail', key: 'detail', width: 60 }, { header: 'By', key: 'actor', width: 20 }];
const label = s => (repairs.STATUSES[s] ? repairs.STATUSES[s].label : s || '');

router.get('/repairs/export/history', ...page, async (req, res, next) => {
  try {
    if (!(await repo.installed())) throw notInstalled();
    const { scope } = await ctx(req);
    const since = /^\d{4}-\d{2}-\d{2}$/.test(req.query.since || '') ? req.query.since : null;
    const rows = (await repo.history({ since })).filter(r => inScope(scope.view, r.site)).map(r => ({ ...r, from: label(r.from_status), to: label(r.to_status),
      fault: r.fault_category ? faults.CATEGORIES[r.fault_category] : '', tagged: { ai: 'AI', user: 'Person' }[r.tag_source] || '',
      repair_cost: r.repair_cost == null ? null : Number(r.repair_cost), advice: r.advice ? `${r.advice.label}: ${(r.advice.reasons || []).join(' ')}` : '',
      source: r.source === 'checkin' ? 'Check-in' : 'Faulty & Repairs' }));
    await sendWorkbook(res, `Repair_history_${day()}`, [{ name: 'Repair history', columns: HISTORY_COLUMNS, rows }]);
  } catch (err) { next(err); }
});

// Every asset with a condition history (or one asset: ?asset=id), with its lifecycle stages.
router.get('/repairs/export/lifecycle', ...page, async (req, res, next) => {
  try {
    if (!(await repo.installed())) throw notInstalled();
    const { scope } = await ctx(req);
    const one = parseInt(req.query.asset, 10);
    const d = await repairs.dashboard(scope, { status: 'all' });
    let list = d.list;
    if (one > 0) {
      const v = await repairs.assetView(scope, one);
      list = [v.asset];
    }
    const assets = list.map(a => ({ ...a, condition: label(a.condition), health: a.health.score, band: a.health.label, chance: a.fault ? a.fault.p : null }));
    const stages = [];
    for (const a of list.slice(0, 500)) {
      for (const s of await repairs.lifecycle(a.id)) stages.push({ asset_tag: a.asset_tag, ...s });
    }
    await sendWorkbook(res, one > 0 ? `Lifecycle_${list[0].asset_tag}_${day()}` : `Lifecycle_${day()}`, [
      { name: 'Assets', columns: ASSET_COLUMNS, rows: assets }, { name: 'Lifecycle', columns: LIFECYCLE_COLUMNS, rows: stages }]);
  } catch (err) { next(err); }
});

module.exports = router;
