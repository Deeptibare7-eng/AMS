// Settings > AI (Phase 5): switch each Claude feature on or off and save the AI thresholds.
// Admin only: the same guards as the rest of Settings > AI (settings.manage, Settings module on).
// The page itself is GET /settings/ai in routes/ai.js; the logic is in src/ai/settingsPanel.js.
const express = require('express');
const panel = require('../ai/settingsPanel');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const { hamsUrl } = require('../core/helpers');

const router = express.Router();
const admin = [authRequired, csrfProtect, perm('settings.manage'), mod('settings')];

const back = (req, res, anchor, type, message) => {
  req.flash(type, message);
  res.redirect(hamsUrl('/settings/ai') + anchor);
};

router.post('/settings/ai/features', ...admin, async (req, res, next) => {
  try {
    const msg = await panel.setFeature(String(req.body.feature || ''), req.body.on === '1', await currentUser(req));
    back(req, res, '#ai-features', 'success', msg);
  } catch (err) {
    if (err.status === 422) return back(req, res, '#ai-features', 'error', err.message);
    next(err);
  }
});

router.post('/settings/ai/thresholds', ...admin, async (req, res, next) => {
  try {
    const r = await panel.saveThresholds(req.body || {}, await currentUser(req));
    back(req, res, '#ai-thresholds', 'success', r.message);
  } catch (err) {
    if (err.status === 422) return back(req, res, '#ai-thresholds', 'error', `Nothing saved. ${err.message}`);
    next(err);
  }
});

module.exports = router;
