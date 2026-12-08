// Green Recycle in bulk: find assets by serial number, asset tag or FAMS barcode (typed, pasted,
// from Asset Aging, or read by Claude from a recycle certificate), then move them to the existing
// "Retired - Green Recycled" status with the recycle date, vendor, certificate number and remarks.
// Each asset gets a stock movement, a lifecycle entry and the details in its register fields.
const db = require('../../core/db');
const audit = require('../../services/auditService');
const assets = require('../../services/assetService');
const ledger = require('../../services/movementLedgerService');
const lifecycle = require('../../services/assetLifecycleService');
const { HttpError } = require('../../core/helpers');
const documents = require('./documents');
const refs = require('./refs');

const GREEN = 'Retired - Green Recycled';
const MAX = 5000;

const SELECT = `SELECT a.id, a.asset_tag, a.serial_number, a.name, a.model_number, a.status, a.assigned_to, a.deleted_at IS NOT NULL AS deleted,
    TO_CHAR(a.purchase_date, 'YYYY-MM-DD') AS purchase_date, c.name AS category, sl.name AS label, l.name AS location_name, u.name AS assigned_name,
    a.custom_fields_data->>'FAMS No. / Barcode' AS fams
  FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id LEFT JOIN status_labels sl ON sl.id = a.status_label_id
  LEFT JOIN locations l ON l.id = a.location_id LEFT JOIN users u ON u.id = a.assigned_to`;

function problemOf(a) {
  if (a.deleted) return 'deleted';
  if (a.label === GREEN) return 'recycled';
  if (a.assigned_to) return 'assigned';
  return null;
}

// codes: serials / asset tags / FAMS numbers. -> { rows: [{ code, asset, problem }], found, missing }
async function match(codes) {
  const list = [...new Set((codes || []).map(c => String(c || '').trim()).filter(Boolean))].slice(0, MAX);
  if (!list.length) return { rows: [], found: 0, missing: 0 };
  const low = list.map(c => c.toLowerCase());
  const found = await db.query(`${SELECT} WHERE lower(a.serial_number) = ANY($1) OR lower(a.asset_tag) = ANY($1)
      OR lower(a.custom_fields_data->>'FAMS No. / Barcode') = ANY($1) ORDER BY a.deleted_at NULLS FIRST, a.id`, [low]);
  const by = new Map();
  for (const a of found) for (const k of [a.serial_number, a.asset_tag, a.fams]) if (k && !by.has(k.toLowerCase())) by.set(k.toLowerCase(), a);
  const seen = new Set();
  const rows = list.map(code => {
    const a = by.get(code.toLowerCase());
    if (!a) return { code, asset: null, problem: 'not_found' };
    if (seen.has(a.id)) return { code, asset: a, problem: 'repeat' };
    seen.add(a.id);
    return { code, asset: a, problem: problemOf(a) };
  });
  return { rows, found: rows.filter(r => r.asset && r.problem !== 'repeat').length, missing: rows.filter(r => !r.asset).length };
}

async function byIds(ids) {
  ids = [...new Set((ids || []).map(Number).filter(Boolean))].slice(0, MAX);
  if (!ids.length) return { rows: [], found: 0, missing: 0 };
  const found = await db.query(`${SELECT} WHERE a.id = ANY($1::int[]) ORDER BY a.purchase_date NULLS LAST, a.id`, [ids]);
  return { rows: found.map(a => ({ code: a.serial_number || a.asset_tag, asset: a, problem: problemOf(a) })), found: found.length, missing: 0 };
}

// input: { asset_ids, recycle_date, vendor, certificate_no, remarks, document_id }
async function apply(input, user) {
  const ids = [...new Set((input.asset_ids || []).map(Number).filter(Boolean))];
  const date = documents.isoDate(input.recycle_date);
  const vendor = String(input.vendor || '').trim().slice(0, 150);
  const cert = String(input.certificate_no || '').trim().slice(0, 100);
  const remarks = String(input.remarks || '').trim().slice(0, 1000);
  const errors = [];
  if (!ids.length) errors.push('Select at least one asset.');
  if (ids.length > MAX) errors.push(`Up to ${MAX} assets at a time.`);
  if (!date) errors.push('Enter the recycle date.');
  else if (date > new Date(Date.now() + 864e5).toISOString().slice(0, 10)) errors.push('The recycle date is in the future.');
  if (!vendor) errors.push('Enter the recycling vendor.');
  if (errors.length) throw new HttpError(errors.join(' '), 422);

  const green = await refs.statusLabel(GREEN);
  if (!green) throw new HttpError(`The status "${GREEN}" is missing: run npm run migrate.`, 500);
  const rows = (await byIds(ids)).rows;
  const blocked = rows.filter(r => r.problem);
  if (blocked.length) {
    const why = { assigned: 'checked out (check it in first)', recycled: 'already green recycled', deleted: 'deleted' };
    throw new HttpError(`Can't recycle: ${blocked.slice(0, 10).map(r => `${r.asset.asset_tag} ${why[r.problem]}`).join('; ')}${blocked.length > 10 ? ` and ${blocked.length - 10} more` : ''}. Untick them and try again.`, 409);
  }
  if (rows.length !== ids.length) throw new HttpError('Some assets were not found.', 404);

  const doc = input.document_id ? await db.get(`SELECT id, file_path, kind, status FROM ai_doc_extractions WHERE id = $1`, [Number(input.document_id)]) : null;
  // Status first through the asset service (scope checks, maintenance sync), then the details.
  await assets.bulkUpdateAssets(ids, { status: 'archived', status_label_id: green }, user);
  const extra = { 'Recycle Date': date, 'Recycle Vendor': vendor, 'Recycle Certificate No.': cert, 'Recycle Remarks': remarks,
    ...(doc && doc.file_path ? { 'Recycle Certificate File': doc.file_path } : {}) };
  for (const k of Object.keys(extra)) if (!extra[k]) delete extra[k];
  await db.tx(async t => {
    await t.run(`UPDATE assets SET custom_fields_data = COALESCE(custom_fields_data, '{}'::jsonb) || $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])`,
      [ids, JSON.stringify(extra)]);
    for (const r of rows) {
      await ledger.record({ module_key: 'assets', item_id: r.asset.id, movement_type: 'disposed', direction: 'out', quantity: 1,
        effective_status: 'archived', reason: 'Green Recycle', reference: cert ? `Certificate ${cert}` : `Recycled by ${vendor}`,
        notes: remarks || null, created_by: user ? user.id : null }, t);
      await lifecycle.record({ asset_id: r.asset.id, event_type: 'green_recycled', title: 'Green recycled',
        detail: [`${vendor} on ${date}`, cert && `certificate ${cert}`, remarks].filter(Boolean).join(' · '), actor: user }, t);
    }
    if (doc) {
      await t.run(`UPDATE ai_doc_extractions SET status = 'saved', saved_by = $2, saved_at = CURRENT_TIMESTAMP,
          final = $3::jsonb, result = jsonb_build_object('asset_ids', $4::jsonb) WHERE id = $1`,
      [doc.id, user ? user.id : null, JSON.stringify({ recycle_date: date, vendor, certificate_no: cert, remarks, asset_ids: ids }), JSON.stringify(ids)]);
    }
  });
  await audit.log(user ? user.id : null, 'ASSET_GREEN_RECYCLED',
    `${ids.length} asset(s) moved to Green Recycle: ${vendor}, ${date}${cert ? `, certificate ${cert}` : ''}${doc ? ` (AI document #${doc.id})` : ''}. `
    + `Tags: ${rows.slice(0, 50).map(r => r.asset.asset_tag).join(', ')}${rows.length > 50 ? ' ...' : ''}`);
  // A recycled laptop drafted for a new joinee: the New Joinees agent drafts another.
  await Promise.resolve().then(() => require('../../services/newJoineeService').ensureDrafts()).catch(() => {});
  return { recycled: ids.length };
}

// The assets a certificate read by Claude lists, matched to the inventory.
async function forDocument(row) {
  const certs = (row.extracted && row.extracted.certificates) || [];
  const codes = certs.flatMap(c => c.items.flatMap(it => [it.serial_number || it.asset_tag]));
  return match(codes);
}

module.exports = { GREEN, match, byIds, apply, forDocument };
