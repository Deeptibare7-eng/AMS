// New Joinees (Asset Management): onboarding asset allocation.
// The allocation agent drafts a laptop + headphones per designation from the
// joinee's own location; an engineer reviews/edits (location-scoped dropdowns)
// and approves. Guarded like the rest of Asset Management.
const express = require('express');
const { authRequired, currentUser } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const { perm, mod } = require('../middleware/permission');
const newJoineeService = require('../services/newJoineeService');
const hrEmail = require('../services/hrEmailService');
const { readMsg, MailParseError } = require('../core/mailMessage');
const authz = require('../services/authorizationService');
const multer = require('multer');
const { hamsUrl, sanitizeBody, intOr, HttpError } = require('../core/helpers');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
// Saved Outlook emails carry their attachments, so they can be larger than a spreadsheet.
const MSG_MAX_MB = 25;
const msgUpload = (req, res, next) => multer({ storage: multer.memoryStorage(), limits: { fileSize: MSG_MAX_MB * 1024 * 1024, files: 1 } })
  .single('file')(req, res, err => next(err && err.code === 'LIMIT_FILE_SIZE'
    ? new HttpError(`The email file is larger than ${MSG_MAX_MB} MB. Save it without large attachments and try again.`, 413) : err));
const json = fn => async (req, res, next) => {
  try { res.json({ ok: true, ...(await fn(req, await currentUser(req))) }); } catch (err) { next(err); }
};

// ---------------- HR Email Upload: saved Outlook .msg → verify → add joinees ----------------
// Upload: reads the email, extracts the joinee details and queues them for verification.
router.post('/new-joinees/hr-email/upload', authRequired, msgUpload, csrfProtect, perm('assets.checkout'), mod('assets'), json(async (req, user) => {
  if (!req.file) throw new HttpError('Choose the saved Outlook email (.msg) to upload.', 422);
  if (!/\.msg$/i.test(req.file.originalname || '')) {
    throw new HttpError('Upload the email saved from Outlook as "Outlook Message Format - Unicode (*.msg)".', 422);
  }
  let message;
  try { message = readMsg(req.file.buffer, req.file.originalname); } catch (err) {
    if (err instanceof MailParseError) throw new HttpError(err.message, 422);
    throw err;
  }
  return hrEmail.ingestMessage(message, { actor: user });
}));

router.get('/new-joinees/hr-email/:id', authRequired, perm('assets.checkout'), mod('assets'), json(async req => ({ intake: await hrEmail.getIntake(req.params.id) })));

// Save the verified details: adds the joinees and drafts their allocation (existing workflow).
router.post('/new-joinees/hr-email/:id/save', authRequired, csrfProtect, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    const r = await hrEmail.saveIntake(req.params.id, req.body && req.body.rows, await currentUser(req));
    if (r.errors) return res.status(422).json({ ok: false, errors: r.errors, message: 'Some details need fixing before they can be saved.' });
    const n = k => r.results.filter(x => x.outcome === k).length;
    const added = n('created') + n('updated');
    if (added || n('unchanged')) {
      req.flash('success', `HR email saved: ${n('created')} joinee(s) added${n('updated') ? `, ${n('updated')} updated` : ''}${n('unchanged') ? `, ${n('unchanged')} already up to date` : ''}.` +
        (added ? ` Laptop/headset recommendations drafted for ${r.recommended} joinee(s) — review and click Allocate.` : ''));
    }
    const warnings = [];
    const skipped = r.results.filter(x => x.outcome === 'skipped');
    if (skipped.length) warnings.push(`${skipped.length} not saved — ${skipped.map(s => `${s.name} (${s.employee_id}): ${s.reason}`).join('; ')}.`);
    if (r.noStock.length) warnings.push(`No available laptops at: ${r.noStock.join(', ')} — those joinees have no laptop recommendation yet.`);
    if (r.defaultedDesignation) warnings.push(`${r.defaultedDesignation} joinee(s) have a designation without a laptop rule; the standard Engineer laptop was recommended.`);
    if (warnings.length) req.flash('error', warnings.join(' '));
    res.json({ ok: true, ...r });
  } catch (err) { next(err); }
});

router.post('/new-joinees/hr-email/:id/discard', authRequired, csrfProtect, perm('assets.checkout'), mod('assets'), json(async (req, user) => {
  const r = await hrEmail.discardIntake(req.params.id, user);
  req.flash('success', `HR email "${r.subject || '(no subject)'}" discarded — no joinees were added.`);
  return r;
}));

// Excel template with the import headers and a "Valid values" sheet.
router.get('/new-joinees/import/template', authRequired, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    const buf = await newJoineeService.importTemplate();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="new-joinees-template.xlsx"');
    res.send(Buffer.from(buf));
  } catch (err) { next(err); }
});

// Import joinees from .xlsx/.csv, then draft recommendations. Nothing is assigned
// until an engineer clicks Allocate.
router.post('/new-joinees/import', authRequired, upload.single('file'), csrfProtect, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    if (!req.file) {
      req.flash('error', 'Choose an Excel (.xlsx) or CSV file to import.');
      return res.redirect(hamsUrl('/new-joinees'));
    }
    try {
      const r = await newJoineeService.importJoinees(req.file.buffer, req.file.originalname, await currentUser(req));
      const spocMsg = r.spocs ? ` Location SPOCs: ${r.spocs.saved} saved for ${r.spocs.locations} location(s).` : '';
      req.flash('success', `Import complete: ${r.created} joinee(s) added, ${r.updated} updated` +
        (r.unchanged ? `, ${r.unchanged} unchanged` : '') +
        `. Laptop/headset recommendations drafted for ${r.recommended} joinee(s) — review and click Allocate.` + spocMsg);
      // One flash per type is shown, so combine all warnings into a single message.
      const warnings = [];
      if (r.skipped.length) {
        const shown = r.skipped.slice(0, 8).map(s => `row ${s.row}${s.employee_id ? ' (' + s.employee_id + ')' : ''}: ${s.reason}`);
        warnings.push(`${r.skipped.length} row(s) skipped — ${shown.join('; ')}${r.skipped.length > 8 ? '; …' : ''}.`);
      }
      if (r.noStock.length) {
        warnings.push(`No available laptops at: ${r.noStock.join(', ')} — those joinees have no laptop recommendation; use a stocked location (see the template's "Valid values" sheet).`);
      }
      if (r.defaultedDesignation) {
        warnings.push(`${r.defaultedDesignation} joinee(s) have a designation without a laptop rule; the standard Engineer laptop was recommended.`);
      }
      if (warnings.length) req.flash('error', warnings.join(' '));
    } catch (err) { req.flash('error', err.message); }
    res.redirect(hamsUrl('/new-joinees'));
  } catch (err) { next(err); }
});

router.get('/new-joinees', authRequired, perm('assets.view'), mod('assets'), async (req, res, next) => {
  try {
    // Recommendation pass: only when some joinee needs a draft (read-only check first),
    // so ordinary page views don't open a write transaction. Never assigns —
    // SPOC review + approval is still required.
    if (await newJoineeService.needsRecommendations()) await newJoineeService.ensureDrafts();
    const newJoinees = await newJoineeService.listJoinees();
    const canImport = await authz.can('assets.checkout', await currentUser(req));
    res.renderPage('new-joinees/index', {
      newJoinees,
      canImport,
      // HR Email Upload: emails awaiting verification + the pickers of the verification form.
      hrEmails: canImport ? await hrEmail.listIntakes() : [],
      hrLocations: canImport ? await hrEmail.locationList() : [],
      designations: Object.entries(newJoineeService.ALLOCATION_RULES).map(([name, r]) => ({ name, label: r.label })),
      designationAliases: newJoineeService.DESIGNATION_ALIASES,
      // Only the joinees' locations are pickable, so don't ship every in-stock laptop.
      allocationOptions: await newJoineeService.allocationOptions(newJoinees.map(j => j.location_id))
    });
  } catch (err) { next(err); }
});

// Engineer edits the agent's draft allocation (location-validated).
router.post('/new-joinees/:id/allocation', authRequired, csrfProtect, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    const actor = await currentUser(req);
    try {
      await newJoineeService.updateDraft(intOr(req.params.id), sanitizeBody(req.body), actor);
      req.flash('success', 'Allocation draft updated.');
    } catch (err) { req.flash('error', err.message); }
    res.redirect(hamsUrl('/new-joinees'));
  } catch (err) { next(err); }
});

// Engineer approves — finalizes through the standard asset checkout +
// accessory assignment writers so Assets/Accessories tabs stay in sync.
router.post('/new-joinees/:id/allocate', authRequired, csrfProtect, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    const actor = await currentUser(req);
    try {
      // The version the engineer saw: approving a joinee that changed since is refused.
      const r = await newJoineeService.approveAllocation(intOr(req.params.id), actor, { version: req.body.version });
      req.flash('success', (r.headphones
        ? 'Laptop and headphones allocated'
        : 'Laptop allocated (no headphones available at this location — issue them later)') +
        ' — now reflected in Hardware' + (r.headphones ? ' and Accessories' : '') + '.' +
        (r.email.status === 'sent' ? ` Allocation email sent to ${r.email.to}${r.email.cc.length ? ' (cc ' + r.email.cc.join(', ') + ')' : ''}.` : ''));
      if (r.email.status !== 'sent') {
        req.flash('error', `Allocation email not sent: ${r.email.error}. Use "Resend email" after fixing it.`);
      }
    } catch (err) { req.flash('error', err.message); }
    res.redirect(hamsUrl('/new-joinees'));
  } catch (err) { next(err); }
});

// Resend the allocation email (e.g. after SMTP setup or once the joinee has an email).
// Preview the allocation email (To / CC / subject / body) without sending it.
router.get('/new-joinees/:id/email/preview', authRequired, perm('assets.view'), mod('assets'), async (req, res) => {
  try {
    res.json({ ok: true, ...(await newJoineeService.previewAllocationEmail(intOr(req.params.id), await currentUser(req))) });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, message: err.message });
  }
});

// Remove a not-yet-allocated joinee (and their pending account) from the tool.
router.post('/new-joinees/:id/remove', authRequired, csrfProtect, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    try {
      const r = await newJoineeService.removeJoinee(intOr(req.params.id), await currentUser(req));
      req.flash('success', `${r.name} (${r.employee_id}) removed from New Joinees${r.accountRemoved ? ' — their pending account was deleted too' : ''}.`);
    } catch (err) { req.flash('error', err.message); }
    res.redirect(hamsUrl('/new-joinees'));
  } catch (err) { next(err); }
});

router.post('/new-joinees/:id/email', authRequired, csrfProtect, perm('assets.checkout'), mod('assets'), async (req, res, next) => {
  try {
    try {
      const r = await newJoineeService.sendAllocationEmail(intOr(req.params.id), await currentUser(req));
      if (r.status === 'sent') req.flash('success', `Allocation email sent to ${r.to}${r.cc.length ? ' (cc ' + r.cc.join(', ') + ')' : ''}.`);
      else req.flash('error', `Allocation email not sent: ${r.error}.`);
    } catch (err) { req.flash('error', err.message); }
    res.redirect(hamsUrl('/new-joinees'));
  } catch (err) { next(err); }
});

module.exports = router;
