// Who may review / approve which new joinees, the notification bell's pending list, and the
// login reminder for Location SPOCs.
//
// Scope: users who may check out assets (IT) see every location; a Location SPOC sees only joiners
// whose office belongs to one of their sites (site_spocs) - never another location's joiners.
const db = require('../core/db');
const authz = require('./authorizationService');
const notifications = require('./notificationService');
const newJoinees = require('./newJoineeService');
const stock = require('./stockSiteService');
const { HttpError } = require('../core/helpers');

const REMINDER_TYPE = 'joinee_reminder';
const UPCOMING_DAYS = 14; // reminder covers joiners starting within this many days (and any overdue)
const OPEN = new Set(['pending', 'draft', 'approving']);

async function scopeFor(user) {
  if (!user) return null;
  if (await authz.can('assets.checkout', user)) return { all: true, sites: null };
  const rows = await db.query('SELECT site FROM site_spocs WHERE user_id = $1 ORDER BY site', [user.id]);
  return rows.length ? { all: false, sites: rows.map(r => r.site) } : null;
}

const inScope = (scope, j) => !!scope && (scope.all || scope.sites.includes(j.site));
const daysUntil = d => {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  return Math.round((new Date(`${String(d).slice(0, 10)}T00:00:00Z`) - today) / 864e5);
};

function summary(j) {
  return {
    id: j.id, name: j.name, employee_id: j.employee_id, designation: j.designation, location: j.location_name, site: j.site,
    date_of_joining: j.date_of_joining, due_in_days: daysUntil(j.date_of_joining), status: j.allocation_status, version: j.version,
    laptop: j.laptop_model ? `${j.laptop_model} ${j.laptop_tag || ''}`.trim() : null, laptop_free: j.laptop_free,
    laptop_summary: j.laptop ? j.laptop.summary : null, draft_source: j.draft_source
  };
}

// Joiners still awaiting approval for this user, soonest joining date first.
async function pending(user) {
  const scope = await scopeFor(user);
  if (!scope) return { scope: null, items: [] };
  const items = (await newJoinees.listJoinees()).filter(j => OPEN.has(j.allocation_status) && inScope(scope, j)).map(summary)
    .sort((a, b) => String(a.date_of_joining).localeCompare(String(b.date_of_joining)) || a.id - b.id);
  return { scope, items };
}

async function assertCanReview(user, id) {
  const scope = await scopeFor(user);
  if (!scope) throw new HttpError('Only Location SPOCs and IT can review new joiner allocations.', 403);
  const j = (await newJoinees.listJoinees()).find(x => x.id === Number(id));
  if (!j || !inScope(scope, j)) throw new HttpError('That joiner is not at your location.', 403);
  return { scope, joinee: j };
}

// Offices a reviewer may move a joiner to: every location for IT, the SPOC's sites' offices otherwise.
async function locationOptions(scope) {
  const locs = await db.query('SELECT id, name FROM locations ORDER BY name');
  return locs.map(l => ({ id: l.id, name: l.name, site: stock.siteOf(l.name) })).filter(l => scope.all ? true : scope.sites.includes(l.site));
}

// Everything the review window needs: details, recommended allocation, alternatives at the site, history.
async function detail(user, id) {
  const { scope, joinee: j } = await assertCanReview(user, id);
  const [options, locations, history, held] = await Promise.all([
    newJoinees.allocationOptions([j.location_id]), locationOptions(scope), newJoinees.joineeHistoryList(j.id),
    db.query(`SELECT draft_laptop_asset_id AS id FROM new_joinees
               WHERE id <> $1 AND draft_laptop_asset_id IS NOT NULL AND allocation_status IN ('draft', 'approving')`, [j.id])
  ]);
  const heldByOthers = new Set(held.map(r => r.id));
  options.laptops = options.laptops.filter(l => !heldByOthers.has(l.id));
  return {
    joinee: {
      ...summary(j), email: j.joinee_email, employment_status: j.employment_status, location_id: j.location_id,
      draft_laptop_asset_id: j.draft_laptop_asset_id, draft_headphone_accessory_id: j.draft_headphone_accessory_id,
      headphone: j.headphone_name ? [j.headphone_name, j.headphone_model].filter(Boolean).join(' ') : null,
      draft_note: j.draft_note, reviewer_notes: j.reviewer_notes, rule: j.rule && j.rule.label,
      edited_by: j.edited_by_name, edited_at: j.details_edited_at, allocated_by: j.allocated_by_name, allocated_at: j.allocated_at,
      approved: j.approved_snapshot || null, spoc_names: j.spoc_names
    },
    laptops: options.laptops.filter(l => l.site === j.site).slice(0, 400),
    headphones: options.headphones.filter(h => h.locationId === j.location_id),
    locations, designations: Object.keys(newJoinees.ALLOCATION_RULES),
    history: history.map(h => ({ ...h, changes: h.changes })),
    can_move: true
  };
}

// The edit payload a reviewer may send (anything else in the body is ignored).
const EDITABLE = ['name', 'email', 'designation', 'employment_status', 'date_of_joining', 'location_id', 'laptop_asset_id', 'headphone_accessory_id', 'reviewer_notes'];
function editsFrom(body) {
  const out = {};
  for (const k of EDITABLE) if (body && Object.prototype.hasOwnProperty.call(body, k)) out[k] = body[k];
  return out;
}

async function save(user, id, body) {
  const { scope, joinee } = await assertCanReview(user, id);
  return newJoinees.saveReview(joinee.id, editsFrom(body.edits || {}), user, { version: body.version, allowedSites: scope.all ? null : scope.sites });
}

// Date of joining: IT (all locations) and the joiner's Location SPOC, at any stage — also after
// allocation (see newJoineeService.updateJoiningDate).
async function changeJoiningDate(user, id, body) {
  const { scope, joinee } = await assertCanReview(user, id);
  return newJoinees.updateJoiningDate(joinee.id, body.date_of_joining, user, { version: body.version, allowedSites: scope.all ? null : scope.sites });
}

async function approve(user, id, body) {
  const { scope, joinee } = await assertCanReview(user, id);
  if (body.version === undefined || body.version === null || body.version === '') {
    throw new HttpError('Reload the joiner before approving (the version you reviewed is missing).', 409);
  }
  return newJoinees.approveAllocation(joinee.id, user, { version: body.version, edits: editsFrom(body.edits || {}), allowedSites: scope.all ? null : scope.sites });
}

// On sign-in: one in-app reminder a day for joiners starting soon (or overdue) that still need
// approval at the user's sites. Returns the list for the welcome pop-up.
async function loginReminder(user) {
  const { scope, items } = await pending(user);
  if (!scope || (scope.all && !(await db.get('SELECT 1 FROM site_spocs WHERE user_id = $1', [user.id])))) {
    // IT staff see the bell; the pop-up reminder is for Location SPOCs.
    return { items: [], scope };
  }
  const due = items.filter(i => i.due_in_days <= UPCOMING_DAYS);
  if (!due.length) return { items: [], scope };
  const already = await db.get(
    `SELECT 1 FROM notifications WHERE user_id = $1 AND type = $2 AND created_at::date = CURRENT_DATE LIMIT 1`, [user.id, REMINDER_TYPE]);
  if (!already) {
    const first = due.slice(0, 5).map(i => `${i.name} (${i.location}, joins ${i.date_of_joining})`).join('; ');
    await notifications.send(user.id, REMINDER_TYPE, `${due.length} new joiner${due.length > 1 ? 's need' : ' needs'} asset approval`,
      `Review and approve the recommended laptop for: ${first}${due.length > 5 ? ` and ${due.length - 5} more` : ''}.`);
  }
  return { items: due, scope };
}

async function reminders(user, limit = 10) {
  return db.query(
    `SELECT id, subject, message, is_read, created_at FROM notifications
      WHERE user_id = $1 AND type = $2 ORDER BY created_at DESC LIMIT $3`, [user.id, REMINDER_TYPE, limit]);
}

async function markRemindersRead(user) {
  await db.run('UPDATE notifications SET is_read = TRUE WHERE user_id = $1 AND type = $2 AND is_read = FALSE', [user.id, REMINDER_TYPE]);
}

module.exports = { REMINDER_TYPE, UPCOMING_DAYS, scopeFor, pending, assertCanReview, detail, save, approve, changeJoiningDate, loginReminder, reminders, markRemindersRead, editsFrom };
