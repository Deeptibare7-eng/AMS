// Bulk add / update from CSV or Excel: the columns are matched to asset fields by name (with the
// usual synonyms), each row is matched to an existing asset by asset tag or serial number, blank
// categories are filled in from the item name, and the preview shows what would be created or
// changed. Nothing is written until the person confirms; rows go through the asset service, so
// each one is checked and logged like a manual entry.
const ExcelJS = require('exceljs');
const db = require('../../core/db');
const audit = require('../../services/auditService');
const assets = require('../../services/assetService');
const { HttpError } = require('../../core/helpers');
const { categorize, matchCategory } = require('./categorize');
const documents = require('./documents');
const refs = require('./refs');

const MAX_ROWS = 5000;
const CONDITIONS = ['New', 'Good', 'Fair', 'Poor', 'Damaged'];

const FIELDS = {
  asset_tag: { label: 'Asset tag', names: ['asset tag', 'asset id', 'tag', 'asset no', 'asset number', 'asset code'] },
  serial_number: { label: 'Serial number', names: ['serial', 'serial no', 'serial number', 'sr no', 's n', 'sn', 'service tag', 'imei', 'serial num'] },
  name: { label: 'Item name', names: ['name', 'item', 'item name', 'asset name', 'description', 'product', 'device', 'item description', 'product name'] },
  category: { label: 'Category', names: ['category', 'type', 'asset type', 'device type', 'asset category'] },
  brand: { label: 'Brand', names: ['brand', 'manufacturer', 'make', 'oem'] },
  model: { label: 'Model', names: ['model', 'model no', 'model number', 'model name'] },
  quantity: { label: 'Quantity', names: ['qty', 'quantity', 'units', 'no of units'] },
  purchase_date: { label: 'Purchase date', names: ['purchase date', 'invoice date', 'date of purchase', 'po date', 'bought on', 'procurement date'] },
  purchase_cost: { label: 'Cost per unit', names: ['cost', 'price', 'unit price', 'amount', 'purchase cost', 'unit cost', 'value', 'rate'] },
  warranty_months: { label: 'Warranty (months)', names: ['warranty', 'warranty months', 'warranty period', 'warranty in months'] },
  warranty_expiry: { label: 'Warranty expiry', names: ['warranty expiry', 'warranty end', 'warranty end date', 'warranty till', 'warranty expiry date'] },
  vendor: { label: 'Vendor', names: ['vendor', 'supplier', 'vendor name', 'supplier name', 'seller'] },
  invoice_number: { label: 'Invoice no.', names: ['invoice', 'invoice no', 'invoice number', 'bill no', 'invoice num'] },
  po_number: { label: 'PO #', names: ['po', 'po no', 'po number', 'purchase order', 'po #'] },
  location: { label: 'Location', names: ['location', 'site', 'office', 'branch', 'asset location'] },
  condition: { label: 'Condition', names: ['condition', 'physical condition', 'grade', 'condition grade'] },
  notes: { label: 'Notes', names: ['notes', 'remarks', 'comments', 'comment'] }
};

const norm = h => String(h || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// headers -> { index: field } (each field used once; exact names first, then "contains").
function mapHeaders(headers) {
  const map = {};
  const used = new Set();
  const pass = test => headers.forEach((h, i) => {
    if (map[i]) return;
    const n = norm(h);
    for (const [field, f] of Object.entries(FIELDS)) {
      if (used.has(field)) continue;
      if (f.names.some(x => test(n, norm(x)))) { map[i] = field; used.add(field); return; }
    }
  });
  pass((n, x) => n === x);
  pass((n, x) => x.length > 3 && (n.startsWith(x + ' ') || n.endsWith(' ' + x)));
  return map;
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  const t = text.replace(/^﻿/, '');
  const sep = (t.split('\n')[0].match(/;/g) || []).length > (t.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(v => String(v).trim() !== ''));
}

function cellText(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.text) return String(v.text);
    if (v.result !== undefined) return cellText(v.result);
    if (v.richText) return v.richText.map(r => r.text).join('');
  }
  return String(v);
}

async function readTable(file) {
  const name = String(file.originalname || '').toLowerCase();
  if (name.endsWith('.csv') || name.endsWith('.txt')) return parseCsv(file.buffer.toString('utf8'));
  if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer);
    const ws = wb.worksheets.find(w => w.actualRowCount > 1) || wb.worksheets[0];
    if (!ws) return [];
    const out = [];
    ws.eachRow({ includeEmpty: false }, r => {
      const vals = [];
      for (let c = 1; c <= ws.columnCount; c++) vals.push(cellText(r.getCell(c).value).trim());
      if (vals.some(Boolean)) out.push(vals);
    });
    return out;
  }
  throw new HttpError('Upload a CSV or Excel (.xlsx) file.', 422);
}

// The header row: the first of the first 10 rows that names at least two known fields.
function findHeader(table) {
  for (let i = 0; i < Math.min(10, table.length); i++) if (Object.keys(mapHeaders(table[i])).length >= 2) return i;
  return 0;
}

const dateOf = v => documents.isoDate(v) || (/^\d{5}$/.test(String(v).trim()) ? new Date(Date.UTC(1899, 11, 30) + Number(v) * 864e5).toISOString().slice(0, 10) : null);
const iso = d => (d ? new Date(d).toISOString().slice(0, 10) : '');

// file -> { columns, mapping, rows } for the preview.
async function preview(file) {
  const table = await readTable(file);
  if (table.length < 2) throw new HttpError('The file has no data rows.', 422);
  const h = findHeader(table);
  const headers = table[h];
  const mapping = mapHeaders(headers);
  if (!Object.values(mapping).some(f => ['name', 'serial_number', 'asset_tag', 'model'].includes(f))) {
    throw new HttpError('No column for the item name, serial number or asset tag was found: check the header row.', 422);
  }
  const body = table.slice(h + 1, h + 1 + MAX_ROWS);
  const raw = body.map((r, i) => {
    const v = { _n: h + 2 + i };
    for (const [idx, field] of Object.entries(mapping)) v[field] = String(r[idx] ?? '').trim();
    return v;
  });
  return { headers, mapping, fields: Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.label])), truncated: table.length - h - 1 > MAX_ROWS, rows: await check(raw) };
}

// Checks rows (also again on Save): match, changes, category, errors.
async function check(raw) {
  const cats = await refs.categories();
  const locs = await refs.locations();
  const tags = raw.map(r => String(r.asset_tag || '').toLowerCase()).filter(Boolean);
  const sns = raw.map(r => String(r.serial_number || '').toLowerCase()).filter(Boolean);
  const existing = tags.length || sns.length ? await db.query(`SELECT a.id, a.asset_tag, a.serial_number, a.name, a.model_number, a.condition_grade, a.notes,
      TO_CHAR(a.purchase_date, 'YYYY-MM-DD') AS purchase_date, a.purchase_cost, TO_CHAR(a.warranty_expiry, 'YYYY-MM-DD') AS warranty_expiry,
      c.name AS category, m.name AS brand, s.name AS vendor, l.name AS location, a.deleted_at IS NOT NULL AS deleted
    FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id LEFT JOIN manufacturers m ON m.id = a.manufacturer_id
    LEFT JOIN suppliers s ON s.id = a.supplier_id LEFT JOIN locations l ON l.id = a.location_id
    WHERE lower(a.asset_tag) = ANY($1) OR lower(a.serial_number) = ANY($2)`, [tags, sns]) : [];
  const byTag = new Map(existing.filter(a => a.asset_tag).map(a => [a.asset_tag.toLowerCase(), a]));
  const bySn = new Map(existing.filter(a => a.serial_number).map(a => [a.serial_number.toLowerCase(), a]));
  const seenSn = new Set(), seenTag = new Set();
  return raw.map(r => {
    const out = { n: r._n, data: {}, action: 'create', match: null, changes: [], errors: [], warnings: [], guessed: null };
    const d = out.data;
    for (const k of Object.keys(FIELDS)) if (r[k] !== undefined && r[k] !== null && String(r[k]).trim() !== '') d[k] = String(r[k]).trim().slice(0, k === 'notes' ? 1000 : 255);
    if (d.purchase_date) { const x = dateOf(d.purchase_date); if (!x) out.errors.push(`Purchase date "${d.purchase_date}" is not a date.`); else d.purchase_date = x; }
    if (d.warranty_expiry) { const x = dateOf(d.warranty_expiry); if (!x) out.errors.push(`Warranty expiry "${d.warranty_expiry}" is not a date.`); else d.warranty_expiry = x; }
    if (d.purchase_cost) { const x = documents.num(d.purchase_cost); if (x === null || x < 0) out.errors.push(`Cost "${d.purchase_cost}" is not a number.`); else d.purchase_cost = x; }
    if (d.warranty_months) { const x = Math.round(documents.num(d.warranty_months)); if (!(x >= 0 && x <= 120)) out.errors.push('Warranty months must be 0 to 120.'); else d.warranty_months = x; }
    if (d.quantity) { const x = Math.round(documents.num(d.quantity)); if (!(x >= 1 && x <= 1000)) out.errors.push('Quantity must be 1 to 1000.'); else d.quantity = x; }
    if (d.condition) { const c = CONDITIONS.find(x => x.toLowerCase() === d.condition.toLowerCase()); if (!c) out.errors.push(`Condition must be ${CONDITIONS.join(', ')}.`); else d.condition = c; }
    if (d.location && !locs.find(l => l.name.toLowerCase() === d.location.toLowerCase())) out.errors.push(`Location "${d.location}" does not exist: add it in Locations first, or fix the name.`);
    const sn = (d.serial_number || '').toLowerCase(), tag = (d.asset_tag || '').toLowerCase();
    if (sn && seenSn.has(sn)) out.errors.push(`Serial ${d.serial_number} appears twice in the file.`);
    if (tag && seenTag.has(tag)) out.errors.push(`Asset tag ${d.asset_tag} appears twice in the file.`);
    if (sn) seenSn.add(sn); if (tag) seenTag.add(tag);
    const hit = (tag && byTag.get(tag)) || (sn && bySn.get(sn)) || null;
    if (hit && hit.deleted) out.errors.push(`${hit.asset_tag} is a deleted asset: restore it from the Archive first.`);
    if (hit && !hit.deleted) {
      out.action = 'update';
      out.match = { id: hit.id, asset_tag: hit.asset_tag };
      if (tag && sn && hit.serial_number && hit.serial_number.toLowerCase() !== sn && bySn.get(sn) && bySn.get(sn).id !== hit.id) out.errors.push(`Serial ${d.serial_number} belongs to another asset (${bySn.get(sn).asset_tag}).`);
      const cmp = { name: hit.name, model: hit.model_number, serial_number: hit.serial_number, category: hit.category, brand: hit.brand, vendor: hit.vendor, location: hit.location,
        purchase_date: hit.purchase_date, purchase_cost: hit.purchase_cost === null ? null : Number(hit.purchase_cost), warranty_expiry: hit.warranty_expiry, condition: hit.condition_grade, notes: hit.notes };
      for (const [k, from] of Object.entries(cmp)) {
        if (d[k] === undefined) continue;
        if (String(from ?? '').toLowerCase() !== String(d[k]).toLowerCase()) out.changes.push({ field: FIELDS[k].label, key: k, from: from ?? '', to: d[k] });
      }
      if (!out.changes.length && !out.errors.length) out.action = 'skip';
      if (d.quantity > 1) out.warnings.push('Quantity is ignored when updating an existing asset.');
    } else {
      if (!d.name) d.name = [d.brand, d.model].filter(Boolean).join(' ');
      if (!d.name) out.errors.push('No item name (or brand and model).');
      if (d.quantity > 1 && d.serial_number) out.errors.push('A row with a serial number is one unit: give each unit its own row.');
      if (!d.category) {
        const g = categorize(d.name, d.brand, d.model);
        if (g) { d.category = g.name; out.guessed = g; out.warnings.push(`Category set to ${g.name} from the item name.`); } else out.errors.push('No category: add one (Laptop, Monitor, ...).');
      } else if (!matchCategory(d.category, cats)) out.warnings.push(`New category "${d.category}" will be created.`);
    }
    if (out.errors.length) out.action = 'error';
    return out;
  });
}

// rows: [{ n, data }] from the preview (possibly edited). Re-checked here.
async function apply(rows, user, { canEdit = false } = {}) {
  if (!Array.isArray(rows) || !rows.length) throw new HttpError('Nothing to save.', 422);
  if (rows.length > 500) throw new HttpError('Send up to 500 rows per request.', 422);
  const checked = await check(rows.map(r => ({ ...(r.data || {}), _n: r.n })));
  const cats = await refs.categories();
  const locs = await refs.locations();
  const results = [];
  let created = 0, updated = 0, failed = 0;
  for (const r of checked) {
    const d = r.data;
    try {
      if (r.action === 'error') throw new HttpError(r.errors.join(' '), 422);
      if (r.action === 'skip') { results.push({ n: r.n, ok: true, action: 'skip', asset_tag: r.match.asset_tag }); continue; }
      const location = d.location ? locs.find(l => l.name.toLowerCase() === d.location.toLowerCase()) : null;
      const common = async () => ({
        ...(d.category ? { category_id: (matchCategory(d.category, cats) || {}).id || await refs.categoryId(d.category) } : {}),
        ...(d.brand ? { manufacturer_id: await refs.manufacturerId(d.brand) } : {}),
        ...(d.vendor ? { supplier_id: await refs.supplierId(d.vendor) } : {}),
        ...(location ? { location_id: location.id } : {}),
        ...(d.model ? { model_number: d.model } : {}), ...(d.purchase_date ? { purchase_date: d.purchase_date } : {}),
        ...(d.purchase_cost !== undefined ? { purchase_cost: d.purchase_cost } : {}),
        ...(d.warranty_expiry ? { warranty_expiry: d.warranty_expiry } : d.warranty_months && d.purchase_date ? { warranty_expiry: require('./invoices').addMonths(d.purchase_date, d.warranty_months) } : {}),
        ...(d.notes ? { notes: d.notes } : {}),
        ...(d.invoice_number ? { 'cf_Invoice No.': d.invoice_number } : {}), ...(d.vendor ? { 'cf_Vendor Name': d.vendor } : {}),
        ...(d.po_number ? { 'cf_PO #': d.po_number } : {})
      });
      if (r.action === 'update') {
        if (!canEdit) throw new HttpError('You may add assets but not change existing ones.', 403);
        const a = await assets.find(r.match.id);
        const base = { asset_tag: a.asset_tag, name: a.name, asset_model_id: a.asset_model_id, category_id: a.category_id, manufacturer_id: a.manufacturer_id,
          supplier_id: a.supplier_id, location_id: a.location_id, sub_location_id: a.sub_location_id, serial_number: a.serial_number, model_number: a.model_number,
          status: a.status, status_label_id: a.status_label_id, purchase_date: iso(a.purchase_date), purchase_cost: a.purchase_cost, warranty_expiry: iso(a.warranty_expiry),
          notes: a.notes, procurement_id: a.procurement_id };
        const next = { ...base, ...(await common()), ...(d.name ? { name: d.name } : {}), ...(d.serial_number ? { serial_number: d.serial_number } : {}) };
        if (next.location_id !== base.location_id) next.sub_location_id = null;
        await assets.updateAsset(a.id, next, user);
        if (d.condition) await db.run('UPDATE assets SET condition_grade = $1 WHERE id = $2', [d.condition, a.id]);
        updated++;
        results.push({ n: r.n, ok: true, action: 'update', id: a.id, asset_tag: a.asset_tag });
      } else {
        const units = d.quantity > 1 ? d.quantity : 1;
        const ids = [];
        for (let u = 0; u < units; u++) {
          const id = await assets.registerAsset({ name: d.name, ...(await common()), ...(d.asset_tag && units === 1 ? { asset_tag: d.asset_tag } : {}),
            serial_number: d.serial_number || '' }, user);
          ids.push(id);
        }
        if (d.condition) await db.run('UPDATE assets SET condition_grade = $1 WHERE id = ANY($2::int[])', [d.condition, ids]);
        created += ids.length;
        const t = await db.query('SELECT asset_tag FROM assets WHERE id = ANY($1::int[]) ORDER BY id', [ids]);
        results.push({ n: r.n, ok: true, action: 'create', id: ids[0], ids, asset_tag: t.map(x => x.asset_tag).join(', ') });
      }
    } catch (err) {
      failed++;
      results.push({ n: r.n, ok: false, error: err.message });
    }
  }
  await audit.log(user ? user.id : null, 'AI_BULK_ENTRY', `Bulk entry: ${created} created, ${updated} updated, ${failed} failed (${rows.length} rows, reviewed before saving).`);
  return { created, updated, failed, results };
}

module.exports = { FIELDS, mapHeaders, parseCsv, readTable, preview, check, apply };
