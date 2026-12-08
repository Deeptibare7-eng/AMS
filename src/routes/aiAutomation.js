// AI automation pages: AI Dashboard (/ai/overview), AI Invoice Upload (/ai/invoices), Bulk Entry &
// Green Recycle (/ai/bulk), Asset Aging (/ai/aging), the issue list review (/ai/issues) and the
// Claude settings (Settings > AI). AI output is only ever shown for review: every write happens on
// a person's Save, through the asset services, and is logged.
const express = require('express');
const multer = require('multer');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const authz = require('../services/authorizationService');
const audit = require('../services/auditService');
const settings = require('../services/settingsService');
const { hamsUrl, HttpError } = require('../core/helpers');
const logger = require('../core/logger');
const claude = require('../ai/llm/claude');
const aiService = require('../ai/aiService');
const invoices = require('../ai/automation/invoices');
const recycle = require('../ai/automation/recycle');
const bulk = require('../ai/automation/bulk');
const aging = require('../ai/automation/aging');
const overview = require('../ai/automation/overview');
const refs = require('../ai/automation/refs');
const issues = require('../services/repairs/issues');
const faults = require('../ai/repairs/faults');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 20 } });
const ID = '(\\d{1,9})';
const BATCH = '([a-f0-9]{16})';
const view = [authRequired, mod('assets'), perm('assets.view')];
const create = [authRequired, mod('assets'), perm('assets.create')];
const edit = [authRequired, mod('assets'), perm('assets.edit')];
const admin = [authRequired, perm('settings.manage')];

// JSON handlers: errors come back as { error, errors } with the HTTP status.
const json = fn => async (req, res) => {
  try {
    res.json(await fn(req, res, await currentUser(req)));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) logger.error(`AI automation ${req.method} ${req.path}: ${err.message}`);
    res.status(status).json({ error: status >= 500 && !(err instanceof claude.AiError) ? `Something went wrong: ${err.message}` : err.message, errors: err.errors || null });
  }
};
const flashBack = (req, res, path, kind, msg) => { req.flash(kind, msg); res.redirect(hamsUrl(path)); };
const multerErr = (mw) => (req, res, next) => mw(req, res, err => {
  if (!err) return next();
  next(new HttpError(err.code === 'LIMIT_FILE_SIZE' ? 'A file is larger than 25 MB.' : err.code === 'LIMIT_FILE_COUNT' ? 'Up to 20 files at a time.' : err.message, 422));
});

// ---------------- AI Dashboard ----------------
router.get('/ai/overview', ...view, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    let brief = null;
    try { const c = JSON.parse(await settings.get('ai', 'briefing', '{}')); if (c.date === new Date().toISOString().slice(0, 10)) brief = c; } catch (_) { brief = null; }
    res.renderPage('automation/overview', { d: await overview.dashboard(), brief, SUGGESTIONS: aging.SUGGESTIONS, CONDITIONS: aging.CONDITIONS,
      canCreate: await authz.can('assets.create', user), canEdit: await authz.can('assets.edit', user) });
  } catch (err) { next(err); }
});
router.post('/ai/overview/briefing', ...view, csrfProtect, json(async (req, res, user) => overview.briefing(user, { refresh: !!req.body.refresh })));

// ---------------- AI Invoice Upload ----------------
router.get('/ai/invoices', ...create, async (req, res, next) => {
  try {
    const ai = await aiService.status('invoice');
    res.renderPage('automation/invoices', { recent: await invoices.recent('invoice'), ready: ai.ready, aiReason: ai.reason, cfg: await claude.config(), MODELS: claude.MODELS });
  } catch (err) { next(err); }
});
router.post('/ai/invoices/upload', authRequired, multerErr(upload.array('files', 20)), csrfProtect, mod('assets'), perm('assets.create'), async (req, res, next) => {
  try {
    const batch = await invoices.upload(req.files, 'invoice', await currentUser(req));
    res.redirect(hamsUrl(`/ai/invoices/batch/${batch}`));
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) return flashBack(req, res, '/ai/invoices', 'error', err.message);
    next(err);
  }
});
router.post('/ai/invoices/manual', ...create, csrfProtect, async (req, res, next) => {
  try { res.redirect(hamsUrl(`/ai/invoices/batch/${await invoices.manual(await currentUser(req))}`)); } catch (err) { next(err); }
});
router.get(`/ai/invoices/batch/:batch${BATCH}.json`, ...create, json(async req => invoices.batch(req.params.batch)));
router.get(`/ai/invoices/batch/:batch${BATCH}`, ...create, async (req, res, next) => {
  try {
    const [b, models, locs] = await Promise.all([invoices.batch(req.params.batch), invoices.laptopModels(), refs.locations()]);
    const stock = require('../services/stockSiteService');
    res.renderPage('automation/invoice_batch', { b, models, locations: locs.map(l => ({ ...l, site: stock.siteOf(l.name) })), STOCK_CODES: stock.STOCK_CODES,
      CONDITIONS: invoices.CONDITIONS, LOW: await require('../ai/automation/documents').lowThreshold() });
  } catch (err) { next(err); }
});
router.post(`/ai/invoices/:id${ID}/save/:idx(\\d{1,3})`, ...create, csrfProtect, json(async (req, res, user) => invoices.saveInvoice(Number(req.params.id), Number(req.params.idx), req.body, user)));
router.post(`/ai/invoices/:id${ID}/retry`, ...create, csrfProtect, json(async (req, res, user) => { await invoices.retry(Number(req.params.id), user); return { ok: true }; }));
router.post(`/ai/invoices/:id${ID}/discard`, ...create, csrfProtect, json(async (req, res, user) => { await invoices.discard(Number(req.params.id), user); return { ok: true }; }));

// ---------------- Bulk Entry & Green Recycle ----------------
router.get('/ai/bulk', ...view, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const [canCreate, canEdit] = [await authz.can('assets.create', user), await authz.can('assets.edit', user)];
    if (!canCreate && !canEdit) throw new HttpError('You need permission to add or edit assets.', 403);
    let preset = null;
    if (req.query.from === 'aging' && Array.isArray(req.session.recycleIds)) { preset = await recycle.byIds(req.session.recycleIds); delete req.session.recycleIds; }
    res.renderPage('automation/bulk', { tab: ['csv', 'recycle'].includes(req.query.tab) ? req.query.tab : (canCreate ? 'csv' : 'recycle'), preset,
      canCreate, canEdit, ready: (await aiService.status('recycle')).ready, aiReason: (await aiService.status('recycle')).reason, FIELDS: bulk.FIELDS, recent: await invoices.recent('recycle', 8) });
  } catch (err) { next(err); }
});
router.post('/ai/bulk/preview', authRequired, multerErr(upload.single('file')), csrfProtect, mod('assets'), perm('assets.create'), json(async req => {
  if (!req.file) throw new HttpError('Choose a CSV or Excel file.', 422);
  return bulk.preview(req.file);
}));
router.post('/ai/bulk/check', ...create, csrfProtect, json(async req => {
  const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 5000) : [];
  return { rows: await bulk.check(rows.map(r => ({ ...(r.data || {}), _n: r.n }))) };
}));
router.post('/ai/bulk/apply', ...create, csrfProtect, json(async (req, res, user) => bulk.apply(req.body.rows, user, { canEdit: await authz.can('assets.edit', user) })));

router.post('/ai/recycle/match', ...edit, csrfProtect, json(async req => (Array.isArray(req.body.ids) ? recycle.byIds(req.body.ids)
  : recycle.match(String(req.body.codes || '').split(/[\s,;]+/)))));
router.post('/ai/recycle/upload', authRequired, multerErr(upload.array('files', 20)), csrfProtect, mod('assets'), perm('assets.edit'),
  json(async (req, res, user) => ({ batch: await invoices.upload(req.files, 'recycle', user) })));
router.get(`/ai/recycle/batch/:batch${BATCH}.json`, ...edit, json(async req => {
  const b = await invoices.batch(req.params.batch);
  for (const f of b.files) if (f.status === 'ready' || f.status === 'saved') f.matches = await recycle.forDocument(f);
  return b;
}));
router.post('/ai/recycle/apply', ...edit, csrfProtect, json(async (req, res, user) => {
  const r = await recycle.apply(req.body, user);
  aging.invalidate();
  return r;
}));

// ---------------- Asset Aging ----------------
router.get('/ai/aging', ...view, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const f = { suggestion: req.query.suggestion || '', condition: req.query.condition || '', category: String(req.query.category || '').slice(0, 100),
      site: String(req.query.site || '').slice(0, 100), q: String(req.query.q || '').slice(0, 100), sort: req.query.sort || 'oldest', page: req.query.page };
    const [list, sum, life] = await Promise.all([aging.list(f), aging.summary(), aging.lifeTable()]);
    res.renderPage('automation/aging', { f, list, sum, life, SUGGESTIONS: aging.SUGGESTIONS, CONDITIONS: aging.CONDITIONS, FACTOR: aging.FACTOR,
      canEdit: await authz.can('assets.edit', user), canAdmin: await authz.can('settings.manage', user) });
  } catch (err) { next(err); }
});
// Only back to Asset Aging itself (with its filters), never anywhere else.
const backTo = req => (/^\/ai\/aging(\?[\w=&%.+-]*)?$/.test(String(req.body.back || '')) ? req.body.back : '/ai/aging');
const idList = v => [].concat(v || []).flatMap(x => String(x).split(',')).map(Number).filter(Boolean);
router.post('/ai/aging/condition', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const n = await aging.setCondition(idList(req.body.ids), req.body.condition, await currentUser(req));
    flashBack(req, res, backTo(req), 'success', `Condition set to ${req.body.condition} for ${n} asset(s).`);
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) return flashBack(req, res, backTo(req), 'error', err.message);
    next(err);
  }
});
router.post('/ai/aging/recycle', ...edit, csrfProtect, async (req, res, next) => {
  try {
    const ids = req.body.all ? await aging.ids({ suggestion: req.body.suggestion, category: req.body.category }) : idList(req.body.ids);
    if (!ids.length) return flashBack(req, res, backTo(req), 'error', 'Select at least one asset.');
    req.session.recycleIds = ids.slice(0, 5000);
    res.redirect(hamsUrl('/ai/bulk?tab=recycle&from=aging'));
  } catch (err) { next(err); }
});
router.post('/ai/aging/life', ...admin, csrfProtect, async (req, res, next) => {
  try {
    const life = {};
    for (const [k, v] of Object.entries(req.body)) if (k.startsWith('life_')) life[k.slice(5)] = v;
    await aging.saveLifeTable(life, await currentUser(req));
    aging.invalidate();
    flashBack(req, res, '/ai/aging', 'success', 'Expected life saved.');
  } catch (err) { next(err); }
});

// ---------------- issue list ----------------
router.get('/ai/issues', ...admin, async (req, res, next) => {
  try {
    // Pending custom issues get a suggested fault type from the in-house fault tagger.
    const rows = (await issues.all()).map(r => (r.status === 'pending' ? { ...r, suggested: faults.tag(r.name) } : r));
    res.renderPage('automation/issues', { rows, CATEGORIES: faults.CATEGORIES });
  } catch (err) { next(err); }
});
router.post(`/ai/issues/:id${ID}/:action(approve|reject|remove)`, ...admin, csrfProtect, async (req, res, next) => {
  try {
    await issues.review(req.params.id, req.params.action, req.body, await currentUser(req));
    flashBack(req, res, '/ai/issues', 'success', 'Issue list updated.');
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) return flashBack(req, res, '/ai/issues', 'error', err.message);
    next(err);
  }
});
router.post('/ai/issues/add', ...admin, csrfProtect, async (req, res, next) => {
  try {
    await issues.review(0, 'add', req.body, await currentUser(req));
    flashBack(req, res, '/ai/issues', 'success', 'Issue added to the dropdown.');
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) return flashBack(req, res, '/ai/issues', 'error', err.message);
    next(err);
  }
});

// ---------------- Settings > AI: Claude ----------------
router.post('/settings/ai/claude', ...admin, csrfProtect, async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const model = claude.MODELS[req.body.claude_model] ? req.body.claude_model : claude.DEFAULT_MODEL;
    const effort = claude.EFFORTS.includes(req.body.claude_effort) ? req.body.claude_effort : 'high';
    await settings.set('ai', 'claude_model', model, user.id);
    await settings.set('ai', 'claude_effort', effort, user.id);
    await audit.log(user.id, 'AI_CLAUDE_SETTINGS', `Claude set to ${model}, effort ${effort}.`);
    flashBack(req, res, '/settings/ai', 'success', `Claude: ${claude.MODELS[model].label}, effort ${effort}.`);
  } catch (err) { next(err); }
});
router.post('/settings/ai/claude/test', ...admin, csrfProtect, json(async (req, res, user) => aiService.ping({ userId: user ? user.id : null })));

module.exports = router;
