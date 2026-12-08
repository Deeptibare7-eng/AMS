// The issue dropdown for faults (Not Powering On, Screen Damage, Battery Issue, ...). "Others" takes
// a typed issue: it is saved as pending so an admin can review it and add it to the list (or reject
// it); until then it is still recorded on the fault. Each issue maps to a fault type (battery,
// screen, keyboard, software, other), which tags the fault the same way a person's choice does.
const db = require('../../core/db');
const audit = require('../auditService');
const { HttpError } = require('../../core/helpers');
const faults = require('../../ai/repairs/faults');

const OTHERS = '__other';

let ready = null;
async function installed() {
  if (ready) return true;
  const r = await db.get(`SELECT to_regclass('public.issue_types') IS NOT NULL AS ok`);
  ready = !!(r && r.ok);
  return ready;
}

async function active() {
  if (!(await installed())) return [];
  return db.query(`SELECT id, name, fault_category FROM issue_types WHERE status = 'active' ORDER BY sort_order, name`);
}

async function all() {
  if (!(await installed())) return [];
  return db.query(`SELECT i.*, u.name AS created_by_name, r.name AS reviewed_by_name FROM issue_types i
    LEFT JOIN users u ON u.id = i.created_by LEFT JOIN users r ON r.id = i.reviewed_by
    ORDER BY CASE i.status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, i.sort_order, i.uses DESC, i.name`);
}

const clean = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 120);

// From the form: { issue_type: id | '__other', issue_other: text } -> { name, fault_category } or null.
async function resolve(input, user) {
  if (!(await installed())) return null;
  const pick = String(input.issue_type || '');
  if (!pick) return null;
  if (pick === OTHERS) {
    const name = clean(input.issue_other);
    if (name.length < 3) throw new HttpError('Describe the issue in the "Other issue" box.', 422);
    const found = await db.get('SELECT * FROM issue_types WHERE lower(name) = lower($1)', [name]);
    if (found) {
      await db.run('UPDATE issue_types SET uses = uses + 1, last_used_at = CURRENT_TIMESTAMP WHERE id = $1', [found.id]);
      return { name: found.name, fault_category: found.status === 'active' ? found.fault_category : null, custom: found.status !== 'active' };
    }
    await db.run(`INSERT INTO issue_types (name, status, is_custom, uses, created_by, last_used_at) VALUES ($1, 'pending', TRUE, 1, $2, CURRENT_TIMESTAMP)`,
      [name, user ? user.id : null]);
    await audit.log(user ? user.id : null, 'ISSUE_TYPE_SUGGESTED', `New issue "${name}" entered under Others (pending review).`);
    return { name, fault_category: null, custom: true };
  }
  const row = await db.get(`SELECT * FROM issue_types WHERE id = $1 AND status = 'active'`, [Number(pick) || 0]);
  if (!row) throw new HttpError('Choose an issue from the list.', 422);
  await db.run('UPDATE issue_types SET uses = uses + 1, last_used_at = CURRENT_TIMESTAMP WHERE id = $1', [row.id]);
  return { name: row.name, fault_category: row.fault_category, custom: false };
}

async function review(id, action, input, user) {
  if (action === 'add') return add(input, user);
  const row = await db.get('SELECT * FROM issue_types WHERE id = $1', [Number(id) || 0]);
  if (!row) throw new HttpError('Issue not found.', 404);
  const cat = faults.CATEGORIES[input.fault_category] ? input.fault_category : (row.fault_category || 'other');
  if (action === 'approve') {
    const name = clean(input.name) || row.name;
    const clash = await db.get('SELECT id FROM issue_types WHERE lower(name) = lower($1) AND id <> $2', [name, row.id]);
    if (clash) throw new HttpError(`"${name}" is already in the list.`, 409);
    await db.run(`UPDATE issue_types SET name = $2, fault_category = $3, status = 'active', reviewed_by = $4, reviewed_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [row.id, name, cat, user ? user.id : null]);
    await audit.log(user ? user.id : null, 'ISSUE_TYPE_APPROVED', `Issue "${name}" added to the dropdown (${faults.CATEGORIES[cat]} fault).`);
  } else if (action === 'reject' || action === 'remove') {
    await db.run(`UPDATE issue_types SET status = 'rejected', reviewed_by = $2, reviewed_at = CURRENT_TIMESTAMP WHERE id = $1`, [row.id, user ? user.id : null]);
    await audit.log(user ? user.id : null, action === 'reject' ? 'ISSUE_TYPE_REJECTED' : 'ISSUE_TYPE_REMOVED', `Issue "${row.name}" ${action === 'reject' ? 'rejected' : 'removed from the dropdown'}.`);
  } else throw new HttpError('Unknown action.', 422);
}

// An admin adds an issue to the dropdown directly (or brings back a removed one).
async function add(input, user) {
  const name = clean(input.name);
  if (name.length < 3) throw new HttpError('Enter the issue name.', 422);
  const cat = faults.CATEGORIES[input.fault_category] ? input.fault_category : 'other';
  await db.run(`INSERT INTO issue_types (name, fault_category, status, is_custom, created_by, reviewed_by, reviewed_at) VALUES ($1, $2, 'active', FALSE, $3, $3, CURRENT_TIMESTAMP)
    ON CONFLICT ((lower(name))) DO UPDATE SET status = 'active', fault_category = EXCLUDED.fault_category, reviewed_by = EXCLUDED.reviewed_by, reviewed_at = CURRENT_TIMESTAMP`,
  [name, cat, user ? user.id : null]);
  await audit.log(user ? user.id : null, 'ISSUE_TYPE_ADDED', `Issue "${name}" added to the dropdown (${faults.CATEGORIES[cat]} fault).`);
}

async function pendingCount() {
  if (!(await installed())) return 0;
  return (await db.get(`SELECT COUNT(*)::int AS n FROM issue_types WHERE status = 'pending'`)).n;
}

module.exports = { OTHERS, installed, active, all, resolve, review, pendingCount };
