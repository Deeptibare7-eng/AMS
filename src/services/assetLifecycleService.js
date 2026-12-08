// Asset lifecycle: employee exit (return to IT), formatting / preparation before re-use, and the
// complete chronological history of an asset.
//
//   Allocated (assignments) -> Returned to IT, status 'returned' / "Pending Preparation"
//     -> Prepared (formatted, checked) -> In Stock -> allocated to the next person ...
//
// History is assembled from records that are only ever added to, never rewritten: assignments
// (a new row per allocation; a return only fills returned_at), asset_maintenance, the stock
// ledger, the audit log and asset_lifecycle_events (append-only by trigger). Re-allocating an
// asset therefore never removes or overwrites who had it before.
const db = require('../core/db');
const audit = require('./auditService');
const ledger = require('./movementLedgerService');
const assetService = require('./assetService');
const inventoryWorkflow = require('./inventoryWorkflowService');
const operations = require('./operationsService');
const stock = require('./stockSiteService');
const cache = require('../core/cache');
const { HttpError, intOr } = require('../core/helpers');

const RETURN_CONDITIONS = {
  needs_preparation: 'Return to IT — format / prepare before re-use',
  repair: 'Needs repair',
  damaged: 'Damaged'
};

// Append one lifecycle event. `q` may be a transaction (t) or the pool.
async function record(ev, q = db) {
  const holder = ev.holder_user_id ? await q.get('SELECT name, employee_id FROM users WHERE id = $1', [ev.holder_user_id]) : null;
  const holderName = holder ? (holder.employee_id && holder.employee_id !== holder.name ? `${holder.name} (${holder.employee_id})` : holder.name) : null;
  return q.insert(
    `INSERT INTO asset_lifecycle_events (asset_id, event_type, title, detail, holder_user_id, holder_name, related_assignment_id, actor_id, actor_name, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamp, CURRENT_TIMESTAMP))`,
    [ev.asset_id, ev.event_type, String(ev.title).slice(0, 255), ev.detail || null, ev.holder_user_id || null, holderName,
      ev.related_assignment_id || null, ev.actor ? ev.actor.id : null, ev.actor ? ev.actor.name : null, ev.occurred_at || null]);
}

// ---------------- employee exit ----------------
async function exitPreview(userId) {
  const user = await db.get('SELECT id, name, employee_id, status, exit_date, exit_reason FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]);
  if (!user) return null;
  const [assets, accessories, licenses] = await Promise.all([
    db.query(`SELECT a.id, a.asset_tag, a.name, a.model_number, a.serial_number, ac.name AS category
                FROM assets a LEFT JOIN asset_categories ac ON ac.id = a.category_id
               WHERE a.assigned_to = $1 AND a.deleted_at IS NULL ORDER BY a.asset_tag`, [userId]),
    db.query(`SELECT aa.id, aa.qty, ac.name FROM accessory_assignments aa JOIN accessories ac ON ac.id = aa.accessory_id
               WHERE aa.user_id = $1 AND aa.returned_at IS NULL ORDER BY aa.id`, [userId]),
    db.query(`SELECT la.id, l.name FROM license_assignments la JOIN licenses l ON l.id = la.license_id
               WHERE la.user_id = $1 AND la.revoked_at IS NULL ORDER BY la.id`, [userId])
  ]);
  return { user, assets, accessories, licenses, conditions: RETURN_CONDITIONS };
}

// Returns everything the employee holds to IT, then marks them exited (status archived, which
// also stops sign-in). Each device is checked in through the standard check-in (assignment closed,
// ledger, audit) with the chosen condition; nothing about earlier holders is touched.
// data: { exit_date, reason, condition_<assetId>: needs_preparation|repair|damaged }
async function exitEmployee(userId, data, actor) {
  userId = intOr(userId);
  const preview = await exitPreview(userId);
  if (!preview) throw new HttpError('User not found.', 404);
  const { user } = preview;
  if (user.status === 'archived' && user.exit_date) throw new HttpError(`${user.name} has already exited.`, 409);
  const exitDate = /^\d{4}-\d{2}-\d{2}$/.test(String(data.exit_date || '')) ? data.exit_date : new Date().toISOString().slice(0, 10);
  const reason = String(data.reason || '').trim().slice(0, 255) || 'Employee exit';
  const note = `Employee exit ${exitDate}: ${reason}`;
  const results = { assets: [], accessories: 0, licenses: 0, errors: [] };

  for (const a of preview.assets) {
    const condition = RETURN_CONDITIONS[data[`condition_${a.id}`]] ? data[`condition_${a.id}`] : 'needs_preparation';
    try {
      await assetService.checkinAsset(a.id, { checkin_condition: condition, checkin_notes: note }, actor);
      const asg = await db.get('SELECT id FROM assignments WHERE asset_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1', [a.id, userId]);
      await record({ asset_id: a.id, event_type: 'employee_exit', title: `Returned to IT — ${user.name} left the organisation`,
        detail: [reason, `exit date ${exitDate}`, `condition: ${RETURN_CONDITIONS[condition]}`].join(' · '),
        holder_user_id: userId, related_assignment_id: asg && asg.id, actor });
      results.assets.push({ id: a.id, tag: a.asset_tag, condition });
    } catch (err) { results.errors.push(`${a.asset_tag}: ${err.message}`); }
  }
  for (const acc of preview.accessories) {
    try { await inventoryWorkflow.returnAssignment('accessories', acc.id, actor ? actor.id : null); results.accessories++; } catch (err) { results.errors.push(`${acc.name}: ${err.message}`); }
  }
  for (const lic of preview.licenses) {
    try { await inventoryWorkflow.returnAssignment('licenses', lic.id, actor ? actor.id : null); results.licenses++; } catch (err) { results.errors.push(`${lic.name}: ${err.message}`); }
  }
  // Only a complete return closes the employee; otherwise they stay active so nothing is left orphaned.
  if (!results.errors.length) {
    await db.run(`UPDATE users SET status = 'archived', exit_date = $1, exit_reason = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
      [exitDate, reason, userId]);
  }
  await audit.log(actor ? actor.id : null, 'USER_EXITED',
    `Employee exit for ${user.name} (${user.employee_id || 'ID ' + userId}): ${results.assets.length} device(s), ${results.accessories} accessory item(s), ` +
    `${results.licenses} licence(s) returned${results.errors.length ? `; ${results.errors.length} failed` : ''}.`);
  cache.del('hams_dashboard_metrics');
  return { ...results, user, exitDate, completed: !results.errors.length };
}

// ---------------- preparation (format before re-use) ----------------
const PREP_CHECKS = {
  data_wiped: 'Previous user data backed up / wiped',
  os_reimaged: 'Formatted and re-imaged (OS + standard software)',
  hardware_checked: 'Hardware checked (battery, keyboard, screen, ports)',
  accounts_removed: 'Previous user removed from device / MDM'
};

// data: { outcome: 'ready' | 'repair', notes, data_wiped, os_reimaged, hardware_checked, accounts_removed }
async function prepareAsset(assetId, data, actor) {
  assetId = intOr(assetId);
  const outcome = data.outcome === 'repair' ? 'repair' : 'ready';
  const checks = Object.keys(PREP_CHECKS).filter(k => data[k] === true || data[k] === 'on' || data[k] === '1' || data[k] === 'true');
  const notes = String(data.notes || '').trim().slice(0, 500);
  if (outcome === 'ready' && !(checks.includes('data_wiped') && checks.includes('os_reimaged'))) {
    throw new HttpError('Confirm the device was wiped and re-imaged before marking it ready.', 422);
  }
  let asset;
  await db.tx(async t => {
    asset = await t.get('SELECT * FROM assets WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [assetId]);
    if (!asset) throw new HttpError('Asset not found.', 404);
    if (asset.assigned_to || asset.status !== 'returned') {
      throw new HttpError('Only devices returned to IT and waiting for preparation can be marked prepared.', 422);
    }
    const last = await t.get(`SELECT s.id, s.user_id FROM assignments s WHERE s.asset_id = $1 ORDER BY s.assigned_at DESC, s.id DESC LIMIT 1`, [assetId]);
    const detail = [checks.map(k => PREP_CHECKS[k]).join('; '), notes].filter(Boolean).join(' · ');
    if (outcome === 'ready') {
      const label = await assetService.statusLabelIdAny(['In Stock', 'Ready to Deploy'], t);
      await t.run(`UPDATE assets SET status = 'available', status_label_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [label, assetId]);
      await ledger.record({ module_key: 'assets', item_id: assetId, movement_type: 'prepared', direction: 'in', quantity: 1,
        to_location_id: asset.location_id, effective_status: 'available', reason: 'Formatted / prepared by IT — ready to allocate',
        notes: detail || null, created_by: actor ? actor.id : null }, t);
      await record({ asset_id: assetId, event_type: 'prepared', title: 'Formatted & prepared by IT — ready to allocate', detail,
        holder_user_id: last && last.user_id, related_assignment_id: last && last.id, actor }, t);
    } else {
      await record({ asset_id: assetId, event_type: 'preparation_failed', title: 'Fault found during preparation — sent for repair', detail,
        holder_user_id: last && last.user_id, related_assignment_id: last && last.id, actor }, t);
    }
  });
  if (outcome === 'repair') {
    await operations.createMaintenance({ asset_id: assetId, title: `Repair after return — ${asset.asset_tag || asset.name}`.slice(0, 150),
      maintenance_type: 'repair', status: 'open', start_date: new Date().toISOString().slice(0, 10),
      notes: notes || 'Fault found while preparing the device for re-use.' }, actor ? actor.id : null);
  }
  await audit.log(actor ? actor.id : null, outcome === 'ready' ? 'ASSET_PREPARED' : 'ASSET_PREPARATION_FAILED',
    `Asset ${asset.asset_tag} ${outcome === 'ready' ? 'formatted / prepared and back in stock' : 'sent for repair during preparation'}.`);
  cache.del('hams_dashboard_metrics');
  return { outcome, asset_tag: asset.asset_tag };
}

// Devices waiting for preparation, oldest return first. sites: limit to these sites (SPOCs).
async function pendingPreparation(sites = null) {
  const rows = await db.query(
    `SELECT a.id, a.asset_tag, a.name, a.model_number, a.serial_number, ac.name AS category, l.name AS location_name,
            a.custom_fields_data->>'Machine Name' AS machine, s.returned_at, s.checkin_notes, u.name AS returned_by_name, u.employee_id
       FROM assets a LEFT JOIN asset_categories ac ON ac.id = a.category_id LEFT JOIN locations l ON l.id = a.location_id
       LEFT JOIN LATERAL (SELECT returned_at, checkin_notes, user_id FROM assignments WHERE asset_id = a.id ORDER BY assigned_at DESC, id DESC LIMIT 1) s ON TRUE
       LEFT JOIN users u ON u.id = s.user_id
      WHERE a.deleted_at IS NULL AND a.status = 'returned' AND a.assigned_to IS NULL
      ORDER BY s.returned_at NULLS FIRST, a.id`);
  const out = rows.map(r => ({ ...r, site: stock.siteOf(String(r.machine || '').match(/stock/i) ? r.machine : '') || stock.siteOf(r.location_name) }));
  return sites ? out.filter(r => sites.includes(r.site)) : out;
}

// ---------------- complete history ----------------
const RETURN_TITLES = {
  needs_preparation: 'Returned to IT — waiting to be formatted / prepared',
  repair: 'Returned — sent for repair', damaged: 'Returned damaged', repair_completed: 'Repair completed'
};
const LEDGER_SHOWN_ELSEWHERE = new Set(['assigned', 'returned', 'returned_for_preparation', 'prepared', 'repair_sent', 'repair_received', 'damaged']);

// Every event in the asset's life, oldest first, plus the current state.
async function timeline(asset) {
  const cf = asset.custom_fields_data || {};
  const ev = [];
  const push = (at, kind, title, detail, extra = {}) => { if (at) ev.push({ at: new Date(at), kind, title, detail: detail || '', ...extra }); };
  push(asset.purchase_date, 'purchase', 'Purchased', [cf['Vendor Name'] && `Vendor: ${cf['Vendor Name']}`, cf['PO #'] && `PO: ${cf['PO #']}`,
    cf['Invoice No.'] && `Invoice: ${cf['Invoice No.']}`, asset.purchase_cost && `Amount: ${asset.purchase_cost}`].filter(Boolean).join(' · '));
  if (/^\d{4}-\d{2}-\d{2}$/.test(cf['Warranty Start Date'] || '')) push(cf['Warranty Start Date'], 'warranty', 'Warranty started');
  if (asset.warranty_expiry) push(asset.warranty_expiry, 'warranty', new Date(asset.warranty_expiry) < new Date() ? 'Warranty ended' : 'Warranty ends');

  const tagRe = `(^|[^A-Za-z0-9-])${String(asset.asset_tag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9-]|$)`;
  const [asg, mv, maint, life, aud] = await Promise.all([
    db.query(`SELECT s.id, s.assigned_at, s.returned_at, s.checkout_notes, s.checkin_notes, s.checkin_condition, s.user_id,
                     u.name AS user_name, u.employee_id, co.name AS out_by, ci.name AS in_by
                FROM assignments s LEFT JOIN users u ON u.id = s.user_id
                LEFT JOIN users co ON co.id = s.checked_out_by LEFT JOIN users ci ON ci.id = s.checked_in_by
               WHERE s.asset_id = $1 ORDER BY s.assigned_at, s.id`, [asset.id]),
    db.query(`SELECT sm.created_at, sm.occurred_at, sm.movement_type, sm.reason, sm.notes, l.name AS to_location, u.name AS actor
                FROM stock_movements sm LEFT JOIN locations l ON l.id = sm.to_location_id LEFT JOIN users u ON u.id = sm.created_by
               WHERE sm.module_key = 'assets' AND sm.item_id = $1 ORDER BY sm.created_at`, [asset.id]),
    db.query(`SELECT m.id, m.title, m.maintenance_type, m.status, m.start_date, m.completion_date, m.cost, m.notes, m.created_at,
                     sup.name AS vendor
                FROM asset_maintenance m LEFT JOIN suppliers sup ON sup.id = m.vendor_id WHERE m.asset_id = $1 ORDER BY m.created_at`, [asset.id]),
    db.query(`SELECT * FROM asset_lifecycle_events WHERE asset_id = $1 ORDER BY occurred_at, id`, [asset.id]),
    asset.asset_tag ? db.query(`SELECT al.created_at, al.action, al.description, u.name AS actor FROM activity_logs al LEFT JOIN users u ON u.id = al.user_id
               WHERE al.description ~* $1 AND al.action NOT IN ('ASSET_PREPARED', 'ASSET_PREPARATION_FAILED', 'ASSET_CONDITION') ORDER BY al.created_at LIMIT 200`, [tagRe]) : []
  ]);

  const whoOf = a => (a.user_name && a.employee_id && a.user_name !== a.employee_id ? `${a.user_name} (${a.employee_id})` : (a.user_name || a.employee_id || 'employee'));
  asg.forEach((a, i) => {
    const who = whoOf(a);
    push(a.assigned_at, 'allocated', `${i === 0 ? 'Allocated' : 'Re-allocated'} to ${who}`,
      [a.checkout_notes, a.out_by && `by ${a.out_by}`].filter(Boolean).join(' · '), { assignment: i + 1, holder: who, current: !a.returned_at });
    if (a.returned_at) {
      const cond = String(a.checkin_condition || '').toLowerCase();
      push(a.returned_at, cond === 'needs_preparation' ? 'returned_it' : cond === 'repair' || cond === 'damaged' ? 'repair' : 'returned',
        `${RETURN_TITLES[cond] || 'Returned'} — from ${who}`, [a.checkin_notes, a.in_by && `by ${a.in_by}`].filter(Boolean).join(' · '), { assignment: i + 1, holder: who });
    }
  });
  for (const m of maint) {
    const label = m.maintenance_type === 'repair' ? 'Repair' : m.maintenance_type.replace(/^\w/, c => c.toUpperCase());
    push(m.start_date || m.created_at, 'repair', `${label} opened: ${m.title}`, [m.vendor && `vendor ${m.vendor}`, m.notes].filter(Boolean).join(' · ').slice(0, 300));
    if (m.completion_date || m.status === 'completed') {
      push(m.completion_date || m.created_at, 'repaired', `${label} completed: ${m.title}`, m.cost ? `cost ${m.cost}` : '');
    }
  }
  for (const l of life) {
    if (l.event_type === 'employee_exit') { push(l.occurred_at, 'exit', l.title, [l.holder_name, l.detail].filter(Boolean).join(' · ')); continue; }
    const kind = { prepared: 'prepared', preparation_failed: 'repair', onboarding_allocation: 'approved',
      condition_faulty: 'repair', condition_under_repair: 'repair', condition_repaired: 'repaired' }[l.event_type] || 'event';
    push(l.occurred_at, kind, l.title, [l.detail, l.actor_name && kind !== 'approved' && `by ${l.actor_name}`].filter(Boolean).join(' · '));
  }
  for (const m of mv) {
    // Condition changes (Faulty & Repairs) are shown once, as their lifecycle event.
    if (LEDGER_SHOWN_ELSEWHERE.has(m.movement_type) || String(m.reason || '').startsWith('Condition: ')) continue;
    push(m.occurred_at || m.created_at, 'ledger', `Stock: ${String(m.movement_type || 'movement').replace(/_/g, ' ')}`,
      [m.to_location && `at ${m.to_location}`, m.reason, m.actor && `by ${m.actor}`].filter(Boolean).join(' · '));
  }
  for (const a of aud) {
    push(a.created_at, 'audit', a.action.replace(/_/g, ' ').toLowerCase().replace(/^\w/, c => c.toUpperCase()),
      [a.description, a.actor && `by ${a.actor}`].filter(Boolean).join(' · '));
  }
  ev.sort((x, y) => x.at - y.at);

  const open = asg.find(a => !a.returned_at);
  const current = open ? { state: 'Allocated', text: `Allocated to ${whoOf(open)} since ${new Date(open.assigned_at).toISOString().slice(0, 10)}` }
    : asset.status === 'returned' ? { state: 'Pending preparation', text: 'Returned to IT — waiting to be formatted / prepared before it can be allocated again' }
      : asset.status === 'available' ? { state: 'In stock', text: 'In stock — available to allocate' }
        : { state: asset.status_label_name || asset.status, text: `Status: ${asset.status_label_name || asset.status}` };
  return { events: ev, current, holders: asg.length };
}

module.exports = { RETURN_CONDITIONS, PREP_CHECKS, record, exitPreview, exitEmployee, prepareAsset, pendingPreparation, timeline };
