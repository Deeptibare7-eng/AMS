// AI Phase 4: the offboarding check. When an employee leaves, everything to recover from them:
//   - devices checked out to them, accessories they hold, licences assigned to them;
//   - devices the register still marks as theirs (the CTID custom field = their employee id) but that
//     are not checked out to them: worth a look before the exit is closed;
//   - open repair jobs for devices received from them (services/repairs).
// And the list of leavers still holding items (left, or leaving within 30 days) for the alerts page.
// Read-only rules over the existing tables: no AI and no changes. The exit itself stays on the
// existing exit page (assetLifecycleService.exitEmployee).
const db = require('../../core/db');
const { HttpError } = require('../../core/helpers');

const SOON_DAYS = 30;
const fmtDate = v => (v ? new Date(v).toISOString().slice(0, 10) : null);

async function forUser(userId) {
  const user = await db.get(`SELECT id, name, employee_id, email, status, TO_CHAR(exit_date, 'YYYY-MM-DD') AS exit_date, deleted_at IS NOT NULL AS deleted
    FROM users WHERE id = $1`, [userId]);
  if (!user) throw new HttpError('User not found.', 404);
  const [assets, accessories, licenses, register, repairs] = await Promise.all([
    db.query(`SELECT a.id, a.asset_tag, a.name, a.model_number, a.serial_number, c.name AS category, l.name AS location_name, sl.name AS label,
        a.purchase_cost::float AS cost, TO_CHAR(MAX(g.assigned_at), 'YYYY-MM-DD') AS since
      FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id LEFT JOIN locations l ON l.id = a.location_id
      LEFT JOIN status_labels sl ON sl.id = a.status_label_id
      LEFT JOIN assignments g ON g.asset_id = a.id AND g.user_id = a.assigned_to AND g.returned_at IS NULL
      WHERE a.assigned_to = $1 AND a.deleted_at IS NULL
      GROUP BY a.id, c.name, l.name, sl.name ORDER BY a.asset_tag`, [userId]),
    db.query(`SELECT aa.id, aa.qty, ac.name FROM accessory_assignments aa JOIN accessories ac ON ac.id = aa.accessory_id
      WHERE aa.user_id = $1 AND aa.returned_at IS NULL ORDER BY aa.id`, [userId]),
    db.query(`SELECT la.id, l.name FROM license_assignments la JOIN licenses l ON l.id = la.license_id
      WHERE la.user_id = $1 AND la.revoked_at IS NULL ORDER BY la.id`, [userId]),
    user.employee_id ? db.query(`SELECT a.id, a.asset_tag, a.name, a.model_number, a.serial_number, c.name AS category, u.name AS holder, a.status
      FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id LEFT JOIN users u ON u.id = a.assigned_to
      WHERE a.deleted_at IS NULL AND a.status <> 'archived' AND a.custom_fields_data->>'CTID' = $1 AND a.assigned_to IS DISTINCT FROM $2
      ORDER BY a.asset_tag LIMIT 200`, [String(user.employee_id), userId]) : [],
    require('../../services/repairs/jobs').openFromPerson(userId)
  ]);
  const left = user.deleted || !['active', 'pending'].includes(user.status || 'active');
  const total = assets.length + accessories.length + licenses.length;
  return {
    user: { ...user, left },
    assets, accessories, licenses,
    register: register.map(r => ({ ...r, note: r.holder ? `checked out to ${r.holder}` : `not checked out (${r.status})` })),
    repairs,
    counts: { assets: assets.length, accessories: accessories.reduce((s, a) => s + (Number(a.qty) || 1), 0), licenses: licenses.length,
      register: register.length, repairs: repairs.length },
    total, value: Math.round(assets.reduce((s, a) => s + (a.cost || 0), 0)),
    clear: total === 0 && !register.length && !repairs.length
  };
}

// People who have left (archived, inactive or deleted) or leave within SOON_DAYS and still hold
// something. Devices are counted in the viewer's location scope; limit 0 returns the counts only.
async function leavers(viewer, { limit = 50 } = {}) {
  const params = [SOON_DAYS];
  let scope = '';
  if (viewer) {
    const s = await require('../../services/authorizationService').locationScopeFor(viewer);
    if (!s.global && s.location_ids.length) { params.push(s.location_ids.map(Number)); scope = ` AND a.location_id = ANY($${params.length}::int[])`; }
  }
  const rows = await db.query(`WITH h AS (SELECT a.assigned_to AS uid, COUNT(*)::int AS n, COALESCE(SUM(a.purchase_cost), 0)::float AS value
        FROM assets a WHERE a.deleted_at IS NULL AND a.assigned_to IS NOT NULL${scope} GROUP BY 1),
      acc AS (SELECT user_id AS uid, COALESCE(SUM(qty), COUNT(*))::int AS n FROM accessory_assignments WHERE returned_at IS NULL GROUP BY 1),
      lic AS (SELECT user_id AS uid, COUNT(*)::int AS n FROM license_assignments WHERE revoked_at IS NULL GROUP BY 1)
    SELECT u.id, u.name, u.employee_id, u.status, TO_CHAR(u.exit_date, 'YYYY-MM-DD') AS exit_date, u.deleted_at IS NOT NULL AS deleted,
      COALESCE(h.n, 0) AS assets, COALESCE(acc.n, 0) AS accessories, COALESCE(lic.n, 0) AS licenses, COALESCE(h.value, 0) AS value,
      CASE WHEN u.deleted_at IS NOT NULL OR COALESCE(u.status, 'active') NOT IN ('active', 'pending') THEN 'left' ELSE 'leaving' END AS kind
    FROM users u LEFT JOIN h ON h.uid = u.id LEFT JOIN acc ON acc.uid = u.id LEFT JOIN lic ON lic.uid = u.id
    WHERE (u.deleted_at IS NOT NULL OR COALESCE(u.status, 'active') NOT IN ('active', 'pending')
        OR (u.exit_date IS NOT NULL AND u.exit_date <= CURRENT_DATE + $1::int))
      AND COALESCE(h.n, 0) + COALESCE(acc.n, 0) + COALESCE(lic.n, 0) > 0
    ORDER BY kind DESC, u.exit_date NULLS LAST, u.name`, params);
  return {
    people: rows.length,
    items: rows.reduce((s, r) => s + r.assets + r.accessories + r.licenses, 0),
    devices: rows.reduce((s, r) => s + r.assets, 0),
    left: rows.filter(r => r.kind === 'left').length,
    leaving: rows.filter(r => r.kind === 'leaving').length,
    soonDays: SOON_DAYS,
    rows: limit ? rows.slice(0, limit).map(r => ({ ...r, exit_date: fmtDate(r.exit_date) })) : []
  };
}

module.exports = { SOON_DAYS, forUser, leavers };
