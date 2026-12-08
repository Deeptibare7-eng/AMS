// AI Phase 4 pages: the AI Assistant (/ai/assistant), Warranty & Lifecycle Alerts (/ai/alerts), the
// weekly AI Insights on the AI Dashboard, the Data Quality checker (/ai/data-quality) and the
// offboarding check on an employee's exit page. Each one works without AI (the key missing, Claude
// down or the feature switched off): Claude only reads the question or writes the summary text.
// Nothing AI-generated is saved without a person's say-so, and every fix is recorded so it can be undone.
const express = require('express');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const authz = require('../services/authorizationService');
const logger = require('../core/logger');
const { hamsUrl, HttpError } = require('../core/helpers');
const aiService = require('../ai/aiService');
const assistant = require('../ai/automation/assistant');
const forecast = require('../ai/automation/forecast');
const offboard = require('../ai/automation/offboardCheck');
const insights = require('../ai/automation/insights');
const dataFixes = require('../ai/automation/dataFixes');

const router = express.Router();
const ID = '(\\d{1,9})';
const view = [authRequired, mod('assets'), perm('assets.view')];
const edit = [authRequired, mod('assets'), perm('assets.edit')];
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const pageNo = v => Math.min(Math.max(parseInt(v, 10) || 1, 1), 10000);

// JSON handlers: { error } with the HTTP status; AI errors say what went wrong, others stay generic.
const json = fn => async (req, res) => {
  try {
    res.json(await fn(req, await currentUser(req)));
  } catch (err) {
    // AI unavailable (off, no key, Claude down): 503 with the reason; the page itself keeps working.
    const status = err.status || (err instanceof aiService.AiError ? 503 : 500);
    if (status >= 500 && !(err instanceof aiService.AiError)) logger.error(`AI insights ${req.method} ${req.path}: ${err.message}`);
    res.status(status).json({ error: status >= 500 && !(err instanceof aiService.AiError) ? 'Something went wrong: try again.' : err.message });
  }
};

// ---------------- AI Assistant ----------------
router.get('/ai/assistant', ...view, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const q = text(req.query.q, 200).trim();
    let r = null, error = null;
    if (q) {
      try { r = await assistant.ask(q, user, { page: pageNo(req.query.page) }); } catch (err) {
        if (err instanceof HttpError && err.status < 500) error = err.message;
        else { logger.error(`AI assistant: ${err.message}`); error = 'The search could not run: try again, or use the filters in Hardware.'; }
      }
    }
    res.renderPage('automation/assistant', { q, r, error, EXAMPLES: assistant.EXAMPLES, ai: await aiService.status('assistant') });
  } catch (err) { next(err); }
});

// ---------------- Warranty & Lifecycle Alerts ----------------
router.get('/ai/alerts', ...view, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const [d, leavers] = await Promise.all([forecast.page(user, { days: req.query.days }), offboard.leavers(user, { limit: 50 })]);
    res.renderPage('automation/alerts', { d, leavers, WINDOWS: forecast.WINDOWS, ai: await aiService.status('alerts'),
      canExit: (await authz.can('assets.checkout', user)) || (await authz.can('personnel.manage', user)) });
  } catch (err) { next(err); }
});
router.post('/ai/alerts/plan', ...view, csrfProtect, json(async (req, user) => forecast.plan(user)));

// ---------------- weekly AI Insights (card on the AI Dashboard) ----------------
router.get('/ai/insights.json', ...view, json(async () => insights.latest()));
// Counting again rewrites this week's report: people who add or edit assets may do it.
router.post('/ai/insights/refresh', ...view, csrfProtect, json(async (req, user) => {
  if (!(await authz.can('assets.edit', user)) && !(await authz.can('assets.create', user))) throw new HttpError('You need permission to add or edit assets.', 403);
  return insights.generate({ user });
}));

// ---------------- Data Quality ----------------
router.get('/ai/data-quality', ...view, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const [r, recent] = await Promise.all([dataFixes.report(user), dataFixes.recent(20)]);
    res.renderPage('automation/data_quality', { r, recent, KINDS: dataFixes.KINDS, canEdit: await authz.can('assets.edit', user),
      tab: ['tags', 'dupes', 'invoices', 'models', 'dates', 'history'].includes(req.query.tab) ? req.query.tab : 'models' });
  } catch (err) { next(err); }
});
const backToTab = (req, res, kind, msg) => {
  const tab = { model_name: 'models', invoice_link: 'invoices', service_tag: req.body.from === 'dupes' ? 'dupes' : 'tags' }[req.body.kind] || 'history';
  req.flash(kind, msg);
  res.redirect(hamsUrl(`/ai/data-quality?tab=${tab}`));
};
router.post('/ai/data-quality/fix', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const r = await dataFixes.apply(text(req.body.kind, 20), {
      key: text(req.body.key, 200), to: text(req.body.to, 200), procurement_id: text(req.body.procurement_id, 12), asset_id: text(req.body.asset_id, 12), serial: text(req.body.serial, 80)
    }, await currentUser(req));
    backToTab(req, res, 'success', `${r.message} Recorded as fix #${r.fix}: it can be undone under History.`);
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) return backToTab(req, res, 'error', err.message);
    next(err);
  }
});
router.post(`/ai/data-quality/undo/:id${ID}`, ...edit, csrfProtect, async (req, res, next) => {
  try {
    const r = await dataFixes.undo(Number(req.params.id), await currentUser(req));
    req.flash('success', r.message);
  } catch (err) {
    if (!(err instanceof HttpError && err.status < 500)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect(hamsUrl('/ai/data-quality?tab=history'));
});

// ---------------- offboarding check (on the exit page) ----------------
// The same people who may process an exit: IT (assets.checkout) or HR (personnel.manage).
router.get(`/users/:id${ID}/offboarding.json`, authRequired, json(async (req, user) => {
  if (!(await authz.can('assets.checkout', user)) && !(await authz.can('personnel.manage', user))) throw new HttpError('You do not have permission to process employee exits.', 403);
  return offboard.forUser(Number(req.params.id));
}));

module.exports = router;
