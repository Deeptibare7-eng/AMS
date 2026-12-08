// AI Phase 2: Recommended Assets for a new joinee, one-click Assign, and the Idle Inventory widget.
// Guarded like New Joinees: viewing needs assets.view, assigning needs assets.checkout (the same as
// the existing Allocate button). Assign goes through the existing approval (see ai/automation/joinees).
const express = require('express');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const logger = require('../core/logger');
const { hamsUrl, intOr } = require('../core/helpers');
const { AiError } = require('../ai/aiService');
const rec = require('../ai/automation/joinees');

const router = express.Router();
const view = [authRequired, mod('assets'), perm('assets.view')];

const json = fn => async (req, res) => {
  try {
    res.json(await fn(req, await currentUser(req)));
  } catch (err) {
    const status = err.status || (err instanceof AiError ? 503 : 500);
    if (status >= 500 && !(err instanceof AiError)) logger.error(`Joinee recommendations ${req.method} ${req.path}: ${err.message}`);
    res.status(status).json({ error: status >= 500 && !(err instanceof AiError) ? 'Something went wrong: try again.' : err.message });
  }
};

// The ranked laptops (rule-based reasons), the onboarding kit and whether the AI can add its reasons.
router.get('/new-joinees/:id/recommendations', ...view, json(req => rec.recommend(intOr(req.params.id, 0), { limit: intOr(req.query.limit, rec.LIMIT) })));

// The AI's one-line reasons for the same list. POST (with CSRF) because it calls Claude.
router.post('/new-joinees/:id/recommendations/reasons', ...view, csrfProtect, json((req, user) => rec.aiReasons(intOr(req.params.id, 0), user)));

// One click: allocate this recommended laptop through the existing approval.
router.post('/new-joinees/:id/recommendations/assign', authRequired, csrfProtect, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    const actor = await currentUser(req);
    try {
      const r = await rec.assign(intOr(req.params.id, 0), req.body.asset_id, actor, { version: req.body.version, rank: intOr(req.body.rank, 0) || null });
      req.flash('success', (r.headphones ? 'Recommended laptop and headphones allocated' : 'Recommended laptop allocated (no headphones available at this location — issue them later)')
        + ' — now reflected in Hardware' + (r.headphones ? ' and Accessories' : '') + '.'
        + (r.email.status === 'sent' ? ` Allocation email sent to ${r.email.to}${r.email.cc.length ? ' (cc ' + r.email.cc.join(', ') + ')' : ''}.` : ''));
      if (r.email.status !== 'sent') req.flash('error', `Allocation email not sent: ${r.email.error}. Use "Resend email" after fixing it.`);
    } catch (err) { req.flash('error', err.message); }
    res.redirect(hamsUrl('/new-joinees'));
  } catch (err) { next(err); }
});

// Idle Inventory: in stock and unassigned for more than X days (Settings > AI). ?category=Laptop
router.get('/ai/idle-inventory.json', ...view, json(req => rec.idle({ category: String(req.query.category || '').slice(0, 100) || null })));

// Redeployment suggestions for idle stock: the rule-based ones (GET), or the AI's (POST, with CSRF,
// because it calls Claude). Suggestions only: nothing is moved or saved.
router.get('/ai/idle-inventory/suggestions.json', ...view, json(() => rec.redeploy()));
router.post('/ai/idle-inventory/suggestions', ...view, csrfProtect, json((req, user) => rec.redeploy({ ai: true, user })));

module.exports = router;
