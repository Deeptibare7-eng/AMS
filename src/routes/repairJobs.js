// AI Phase 3: repair jobs (/repairs/jobs). The repair dashboard and list, "Report Fault / Receive for
// Repair" on an asset, a job's page (move it on, edit details, history), and the form's helpers: the
// fault-category suggestion (AI, else keywords) and the live checks (warranty, repeat failures,
// repair or replace). Guarded like Faulty & Repairs: repairs.view to see, repairs.update to change,
// and only at the user's sites (services/repairs/scope).
const express = require('express');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const logger = require('../core/logger');
const { hamsUrl, HttpError } = require('../core/helpers');
const jobs = require('../services/repairs/jobs');
const { scopeFor } = require('../services/repairs/scope');

const router = express.Router();
const ID = '(\\d{1,9})';
const page = [authRequired, mod('repairs'), perm('repairs.view')];
const change = [authRequired, mod('repairs'), perm('repairs.update'), csrfProtect];
const ctx = async req => { const user = await currentUser(req); return { user, scope: await scopeFor(user) }; };
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const back = (req, res, path, kind, msg) => { req.flash(kind, msg); res.redirect(hamsUrl(path)); };
const json = fn => async (req, res) => {
  try {
    const { user, scope } = await ctx(req);
    res.json(await fn(req, user, scope));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) logger.error(`Repair jobs ${req.method} ${req.path}: ${err.message}`);
    res.status(status).json({ error: status >= 500 ? 'Something went wrong: try again.' : err.message });
  }
};

// The repair dashboard: open jobs by stage, overdue returns, cost per month, common faults by model, the list.
router.get('/repairs/jobs', ...page, async (req, res, next) => {
  try {
    const { scope } = await ctx(req);
    const d = await jobs.dashboard(scope, { view: text(req.query.view, 20), q: text(req.query.q, 100) });
    res.renderPage('repairs/jobs', { d, canAct: !!(scope.act.all || (scope.act.sites || []).length), STAGES: jobs.STAGES, OPEN: jobs.OPEN });
  } catch (err) { next(err); }
});

// Report Fault / Receive for Repair: the form for one asset.
router.get(`/repairs/jobs/new/:asset${ID}`, ...page, async (req, res, next) => {
  try {
    const { scope } = await ctx(req);
    const f = await jobs.formFor(scope, req.params.asset);
    if (f.open) return back(req, res, `/repairs/jobs/${f.open.id}`, 'error', `${f.asset.asset_tag} already has an open repair job (#${f.open.id}, ${f.open.stage_label}).`);
    res.renderPage('repairs/job_form', { f, CATEGORIES: jobs.CATEGORIES, PRIORITIES: jobs.PRIORITIES, TYPES: jobs.TYPES, today: jobs.today() });
  } catch (err) { next(err); }
});

router.post(`/repairs/jobs/new/:asset${ID}`, ...change, async (req, res, next) => {
  const assetId = Number(req.params.asset);
  try {
    const { user, scope } = await ctx(req);
    const r = await jobs.open(scope, assetId, req.body, user);
    const rec = r.checks.recommendation;
    back(req, res, `/repairs/jobs/${r.id}`, 'success', `Repair job #${r.id} opened for ${r.asset.asset_tag}: it shows as Under Repair (In Repair in Stock Inventory) until the job is closed.`
      + ` Advice: ${rec.label}.${r.checks.warranty.active ? ' ' + r.checks.warranty.text : ''}`);
  } catch (err) {
    if (err instanceof HttpError && err.status < 500 && err.status !== 404) return back(req, res, `/repairs/jobs/new/${assetId}`, 'error', err.message);
    next(err);
  }
});

router.get(`/repairs/jobs/:id${ID}`, ...page, async (req, res, next) => {
  try {
    const { scope } = await ctx(req);
    const v = await jobs.view(scope, req.params.id);
    res.renderPage('repairs/job', { v, CATEGORIES: jobs.CATEGORIES, PRIORITIES: jobs.PRIORITIES, TYPES: jobs.TYPES, STAGES: jobs.STAGES, today: jobs.today() });
  } catch (err) { next(err); }
});

// Move the job on: body.to = the next stage, plus its details and a note.
router.post(`/repairs/jobs/:id${ID}/stage`, ...change, async (req, res, next) => {
  const id = Number(req.params.id);
  try {
    const { user, scope } = await ctx(req);
    const r = await jobs.advance(scope, id, text(req.body.to, 20), req.body, user);
    const S = jobs.STAGES[r.to];
    back(req, res, `/repairs/jobs/${id}`, 'success', `Moved to ${S.label}.`
      + ({ repaired: ' The asset shows as Repaired: close the job with Returned to User or Back to Stock.', back_to_stock: ' The asset is back in stock and available.',
        returned_to_user: ' The asset is checked out to the employee again.', scrapped: ' The asset is scrapped.' }[r.to] || ''));
  } catch (err) {
    if (err instanceof HttpError && err.status < 500 && err.status !== 404) return back(req, res, `/repairs/jobs/${id}`, 'error', err.message);
    next(err);
  }
});

// Edit the details (vendor, cost, dates, priority, category...) without moving it on.
router.post(`/repairs/jobs/:id${ID}`, ...change, async (req, res, next) => {
  const id = Number(req.params.id);
  try {
    const { user, scope } = await ctx(req);
    const r = await jobs.update(scope, id, req.body, user);
    back(req, res, `/repairs/jobs/${id}`, 'success', Object.keys(r.changes).length ? 'Repair details saved.' : 'Note added.');
  } catch (err) {
    if (err instanceof HttpError && err.status < 500 && err.status !== 404) return back(req, res, `/repairs/jobs/${id}`, 'error', err.message);
    next(err);
  }
});

// The fault category for remarks: the AI's suggestion (POST with CSRF: it may call Claude), else keywords.
router.post('/repairs/api/suggest-category', ...page, csrfProtect, json((req, user) =>
  jobs.suggestCategory(text(req.body.remarks, 2000), { model: text(req.body.model, 150), user })));

// The checks for the form as it is filled in (fixed rules, no AI): warranty, repeat failures, repair or replace.
router.get(`/repairs/api/job-checks/:asset${ID}`, ...page, json(async (req, user, scope) => {
  const f = await jobs.formFor(scope, req.params.asset);
  const category = jobs.CATEGORIES[req.query.category] ? req.query.category : null;
  const cost = req.query.cost !== undefined && req.query.cost !== '' && Number(req.query.cost) >= 0 ? Number(req.query.cost) : null;
  return jobs.checks(f.asset, { category, cost });
}));

module.exports = router;
