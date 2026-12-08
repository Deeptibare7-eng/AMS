// New joiner review (notification bell + review window), employee exit, and device preparation.
// SPOCs hold no asset permissions, so every joinee action checks review scope instead: IT
// (assets.checkout) sees all locations, a Location SPOC only joiners at their own sites.
const express = require('express');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const authz = require('../services/authorizationService');
const review = require('../services/joineeReviewService');
const lifecycle = require('../services/assetLifecycleService');
const db = require('../core/db');
const { hamsUrl, intOr, HttpError } = require('../core/helpers');

const router = express.Router();
const json = fn => async (req, res, next) => {
  try { res.json(await fn(req, await currentUser(req))); } catch (err) { next(err); }
};

// ---------------- new joiner review (JSON, used by the bell / review window) ----------------
router.get('/joinee-review/api/pending', authRequired, mod('assets'), json(async (req, user) => {
  const { scope, items } = await review.pending(user);
  const reminders = scope ? await review.reminders(user, 8) : [];
  return { reviewer: !!scope, all: !!(scope && scope.all), sites: scope && scope.sites, count: items.length, items, reminders,
    unread_reminders: reminders.filter(r => !r.is_read).length };
}));

router.post('/joinee-review/api/reminders/read', authRequired, csrfProtect, json(async (req, user) => {
  await review.markRemindersRead(user);
  return { ok: true };
}));

router.get('/joinee-review/api/:id', authRequired, mod('assets'), json((req, user) => review.detail(user, intOr(req.params.id, 0))));

router.post('/joinee-review/api/:id/save', authRequired, csrfProtect, mod('assets'), json(async (req, user) => {
  const r = await review.save(user, intOr(req.params.id, 0), req.body || {});
  return { ok: true, ...r, detail: await review.detail(user, intOr(req.params.id, 0)) };
}));

router.post('/joinee-review/api/:id/joining-date', authRequired, csrfProtect, mod('assets'), json(async (req, user) => {
  const r = await review.changeJoiningDate(user, intOr(req.params.id, 0), req.body || {});
  return { ok: true, ...r, detail: await review.detail(user, intOr(req.params.id, 0)) };
}));

router.post('/joinee-review/api/:id/approve', authRequired, csrfProtect, mod('assets'), json(async (req, user) => {
  const r = await review.approve(user, intOr(req.params.id, 0), req.body || {});
  return { ok: true, version: r.version, headphones: r.headphones,
    email: r.email ? { status: r.email.status, to: r.email.to, error: r.email.error } : null };
}));

// ---------------- employee exit ----------------
// IT (assets.checkout) or HR (personnel.manage) may process an exit.
async function canExit(user) {
  return (await authz.can('assets.checkout', user)) || (await authz.can('personnel.manage', user));
}
const exitGuard = (req, res, next) => currentUser(req).then(canExit).then(ok => (ok ? next() : next(new HttpError('You do not have permission to process employee exits.', 403))), next);

router.get('/users/:id/exit', authRequired, exitGuard, async (req, res, next) => {
  try {
    const preview = await lifecycle.exitPreview(intOr(req.params.id, 0));
    if (!preview) return res.renderPage('_error', { message: 'User not found', statusCode: 404 });
    res.renderPage('users/exit', { ...preview, today: new Date().toISOString().slice(0, 10) });
  } catch (err) { next(err); }
});

router.post('/users/:id/exit', authRequired, csrfProtect, exitGuard, async (req, res, next) => {
  const id = intOr(req.params.id, 0);
  try {
    const r = await lifecycle.exitEmployee(id, req.body || {}, await currentUser(req));
    const what = `${r.assets.length} device(s)${r.accessories ? `, ${r.accessories} accessory item(s)` : ''}${r.licenses ? `, ${r.licenses} licence(s)` : ''}`;
    if (r.completed) {
      req.flash('success', `${r.user.name} marked as exited on ${r.exitDate}. ${what} returned to IT` +
        (r.assets.some(a => a.condition === 'needs_preparation') ? ' — devices are in the Preparation queue until formatted.' : '.'));
    } else {
      req.flash('error', `Exit not completed: ${r.errors.join('; ')}. ${what} were returned; fix the rest and run the exit again.`);
    }
    return res.redirect(hamsUrl(`/users/${id}`));
  } catch (err) {
    if (!err.status) return next(err);
    req.flash('error', err.message);
    res.redirect(hamsUrl(`/users/${id}/exit`));
  }
});

// ---------------- preparation (format before re-use) ----------------
// IT sees every device waiting; a SPOC sees (and prepares) devices at their own sites.
async function prepScope(user) {
  if (await authz.can('assets.checkout', user)) return { all: true, sites: null };
  const rows = await db.query('SELECT site FROM site_spocs WHERE user_id = $1', [user.id]);
  return rows.length ? { all: false, sites: rows.map(r => r.site) } : null;
}

router.get('/preparation-queue', authRequired, mod('assets'), async (req, res, next) => {
  try {
    const scope = await prepScope(await currentUser(req));
    if (!scope) return res.status(403).renderPage('_error', { statusCode: 403, message: 'The preparation queue is for IT and Location SPOCs.' });
    res.renderPage('assets/preparation', { items: await lifecycle.pendingPreparation(scope.sites), checks: lifecycle.PREP_CHECKS, scope });
  } catch (err) { next(err); }
});

router.post('/assets/:id/prepare', authRequired, csrfProtect, mod('assets'), async (req, res, next) => {
  const id = intOr(req.params.id, 0);
  const back = req.body.back === 'queue' ? hamsUrl('/preparation-queue') : hamsUrl(`/assets/${id}#history`);
  try {
    const user = await currentUser(req);
    const scope = await prepScope(user);
    if (!scope) throw new HttpError('You do not have permission to prepare devices.', 403);
    if (!scope.all) {
      const item = (await lifecycle.pendingPreparation(scope.sites)).find(x => x.id === id);
      if (!item) throw new HttpError('That device is not waiting for preparation at your location.', 403);
    }
    const r = await lifecycle.prepareAsset(id, req.body || {}, user);
    req.flash('success', r.outcome === 'ready' ? `${r.asset_tag} formatted and back in stock — it can now be allocated.`
      : `${r.asset_tag} sent for repair (maintenance record opened).`);
  } catch (err) {
    if (!err.status) return next(err);
    req.flash('error', err.message);
  }
  res.redirect(back);
});

module.exports = router;
