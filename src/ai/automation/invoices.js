// AI Invoice Upload: store the files, read each with Claude in the background, show the result for
// review, and on Save create the procurement record and one asset per unit. Nothing is written to
// the inventory until a person presses Save; what the AI read and what was saved are both kept
// (ai_doc_extractions) and every save is in the activity log.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../../core/db');
const config = require('../../config');
const logger = require('../../core/logger');
const audit = require('../../services/auditService');
const assets = require('../../services/assetService');
const stockSites = require('../../services/stockSiteService');
const { HttpError } = require('../../core/helpers');
const claude = require('../llm/claude');
const aiService = require('../aiService');
const documents = require('./documents');
const refs = require('./refs');

const DIR = path.join(config.publicDir, 'uploads', 'procurement', 'ai');
const URL_BASE = '/uploads/procurement/ai/';
const MAX_FILES = 20;
const MAX_PDF = 20 * 1024 * 1024;     // the API takes up to 32 MB per request (base64 adds a third)
const MAX_IMAGE = 5 * 1024 * 1024;    // the API's limit per image
const TYPES = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const CONDITIONS = ['New', 'Good', 'Fair', 'Poor', 'Damaged'];

// ---------------- upload + background reading ----------------
function fileType(f) {
  const ext = path.extname(String(f.originalname || '')).toLowerCase();
  const mime = TYPES[ext];
  if (!mime) throw new HttpError(`${f.originalname}: only PDF, JPG, PNG, WebP or GIF files can be read (save TIFF scans as PDF).`, 422);
  if (mime === 'application/pdf' && f.buffer.slice(0, 5).toString() !== '%PDF-') throw new HttpError(`${f.originalname} is not a valid PDF.`, 422);
  const limit = mime === 'application/pdf' ? MAX_PDF : MAX_IMAGE;
  if (f.size > limit) throw new HttpError(`${f.originalname} is larger than ${limit / 1024 / 1024} MB${mime === 'application/pdf' ? ': split it' : ': save it as PDF or a smaller JPG'}.`, 422);
  return { ext, mime };
}

async function upload(files, kind, user) {
  files = (files || []).filter(f => f && f.size);
  if (!files.length) throw new HttpError('Choose at least one file.', 422);
  if (files.length > MAX_FILES) throw new HttpError(`Up to ${MAX_FILES} files at a time.`, 422);
  const ai = await aiService.status(kind === 'recycle' ? 'recycle' : 'invoice');
  if (!ai.ready) throw new HttpError(`${ai.reason} You can still enter it by hand.`, 422);
  const checked = files.map(f => ({ f, ...fileType(f) }));
  fs.mkdirSync(DIR, { recursive: true });
  const batch = crypto.randomBytes(8).toString('hex');
  const ids = [];
  for (const { f, ext, mime } of checked) {
    const sha = crypto.createHash('sha256').update(f.buffer).digest('hex');
    const stored = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(DIR, stored), f.buffer);
    const r = await db.get(`INSERT INTO ai_doc_extractions (batch_id, kind, file_name, file_path, mime_type, file_size, sha256, status, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8) RETURNING id`,
    [batch, kind, String(f.originalname).slice(0, 255), URL_BASE + stored, mime, f.size, sha, user ? user.id : null]);
    ids.push(r.id);
  }
  await audit.log(user ? user.id : null, kind === 'recycle' ? 'AI_RECYCLE_UPLOAD' : 'AI_INVOICE_UPLOAD', `${ids.length} file(s) sent to Claude to read (batch ${batch}).`);
  for (const id of ids) enqueue(id);
  return batch;
}

// An invoice typed in by hand: the same review screen, no AI.
async function manual(user) {
  const batch = crypto.randomBytes(8).toString('hex');
  await db.run(`INSERT INTO ai_doc_extractions (batch_id, kind, file_name, status, extracted, created_by, extracted_at)
    VALUES ($1, 'invoice', 'Entered by hand', 'ready', $2::jsonb, $3, CURRENT_TIMESTAMP)`, [batch, JSON.stringify(documents.blankInvoice()), user ? user.id : null]);
  return batch;
}

const queue = [];
let running = 0;
const CONCURRENCY = 2;
function enqueue(id) { queue.push(id); pump(); }
function pump() {
  while (running < CONCURRENCY && queue.length) {
    const id = queue.shift();
    running++;
    processOne(id).catch(err => logger.error(`AI document ${id}: ${err.message}`)).finally(() => { running--; pump(); });
  }
}
function idle() { return running === 0 && queue.length === 0; }
async function waitIdle() { while (!idle()) await new Promise(r => setTimeout(r, 25)); }

async function processOne(id) {
  const row = await db.get(`UPDATE ai_doc_extractions SET status = 'reading' WHERE id = $1 AND status IN ('queued', 'failed') RETURNING *`, [id]);
  if (!row) return;
  try {
    const buffer = fs.readFileSync(path.join(config.publicDir, row.file_path.replace(/^\/+/, '')));
    const cats = (await refs.categories()).map(c => c.name);
    const r = await documents.read({ name: row.file_name, mime: row.mime_type, buffer }, row.kind, { categories: cats, userId: row.created_by });
    await db.run(`UPDATE ai_doc_extractions SET status = 'ready', extracted = $2::jsonb, model = $3, usage = $4::jsonb, error = NULL, extracted_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [id, JSON.stringify(r.extracted), r.model, JSON.stringify(r.usage)]);
  } catch (err) {
    const e = claude.explain(err);
    await db.run(`UPDATE ai_doc_extractions SET status = 'failed', error = $2 WHERE id = $1`, [id, e.message.slice(0, 1000)]);
  }
}

async function retry(id, user) {
  // A failed file, or one that was read but nothing from it was saved yet.
  const row = await db.get(`UPDATE ai_doc_extractions SET status = 'queued', error = NULL WHERE id = $1 AND file_path IS NOT NULL
      AND (status = 'failed' OR (status = 'ready' AND NOT (COALESCE(result, '{}'::jsonb) ? 'invoices'))) RETURNING id`, [id]);
  if (!row) throw new HttpError('Only a file that failed or was not saved yet can be read again.', 409);
  await audit.log(user ? user.id : null, 'AI_DOC_RETRY', `AI document #${id} sent to Claude again.`);
  enqueue(id);
}

// After a restart: files that were being read when the app stopped can be retried.
async function recoverInterrupted() {
  await db.run(`UPDATE ai_doc_extractions SET status = 'failed', error = 'Interrupted (the app restarted): press Retry.' WHERE status IN ('queued', 'reading')`).catch(() => {});
}

// ---------------- review ----------------
async function duplicates({ invoiceNumbers = [], serials = [], sha = null, excludeId = null }) {
  const inv = [...new Set(invoiceNumbers.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))];
  const sn = [...new Set(serials.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))];
  const [procs, regs, ser, files] = await Promise.all([
    inv.length ? db.query(`SELECT id, invoice_number, TO_CHAR(purchase_date, 'YYYY-MM-DD') AS purchase_date FROM procurement_records WHERE deleted_at IS NULL AND lower(trim(invoice_number)) = ANY($1)`, [inv]) : [],
    inv.length ? db.query(`SELECT lower(trim(custom_fields_data->>'Invoice No.')) AS inv, COUNT(*)::int AS n FROM assets WHERE deleted_at IS NULL AND lower(trim(custom_fields_data->>'Invoice No.')) = ANY($1) GROUP BY 1`, [inv]) : [],
    sn.length ? db.query(`SELECT id, asset_tag, serial_number, deleted_at IS NOT NULL AS deleted FROM assets WHERE lower(serial_number) = ANY($1)`, [sn]) : [],
    sha ? db.query(`SELECT id, TO_CHAR(saved_at, 'YYYY-MM-DD') AS saved_on FROM ai_doc_extractions WHERE sha256 = $1 AND status = 'saved' AND id <> COALESCE($2, 0)`, [sha, excludeId]) : []
  ]);
  const invoices = {};
  for (const p of procs) (invoices[p.invoice_number.trim().toLowerCase()] = invoices[p.invoice_number.trim().toLowerCase()] || { procurement: [], assets: 0 }).procurement.push(p);
  for (const r of regs) (invoices[r.inv] = invoices[r.inv] || { procurement: [], assets: 0 }).assets = r.n;
  const serialMap = {};
  for (const s of ser) serialMap[s.serial_number.toLowerCase()] = { id: s.id, asset_tag: s.asset_tag, deleted: s.deleted };
  return { invoices, serials: serialMap, file: files[0] || null };
}

async function annotate(row) {
  const out = { id: row.id, kind: row.kind, file_name: row.file_name, file_path: row.file_path, status: row.status, error: row.error, model: row.model,
    created_at: row.created_at, result: row.result || {}, extracted: row.extracted || null };
  if (row.status !== 'ready' && row.status !== 'saved') return out;
  const ex = row.extracted || {};
  if (row.kind === 'invoice') {
    const invs = ex.invoices || [];
    const d = await duplicates({ invoiceNumbers: invs.map(i => i.invoice_number && i.invoice_number.value),
      serials: invs.flatMap(i => (i.laptops || []).flatMap(L => L.service_tags.value)), sha: row.sha256, excludeId: row.id });
    out.duplicates = d;
  }
  return out;
}

async function batch(batchId) {
  const rows = await db.query('SELECT * FROM ai_doc_extractions WHERE batch_id = $1 ORDER BY id', [batchId]);
  if (!rows.length) throw new HttpError('Upload not found.', 404);
  return { batch_id: batchId, kind: rows[0].kind, files: await Promise.all(rows.map(annotate)), busy: rows.some(r => r.status === 'queued' || r.status === 'reading') };
}

async function recent(kind = 'invoice', limit = 15) {
  return db.query(`SELECT d.batch_id, MIN(d.created_at) AS created_at, COUNT(*)::int AS files, string_agg(DISTINCT d.status, ',') AS statuses,
      MAX(u.name) AS by_name, SUM(COALESCE(jsonb_array_length(d.result->'asset_ids'), 0))::int AS assets
    FROM ai_doc_extractions d LEFT JOIN users u ON u.id = d.created_by WHERE d.kind = $1
    GROUP BY d.batch_id ORDER BY MIN(d.created_at) DESC LIMIT $2`, [kind, limit]);
}

// ---------------- save ----------------
const s = (v, max = 255) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
function addMonths(iso, months) {
  if (!iso || !months) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + Number(months), 1));
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, last));
  return dt.toISOString().slice(0, 10);
}

function cleanPayload(p) {
  const head = {
    vendor: s(p.vendor, 150), invoice_number: s(p.invoice_number, 100), invoice_date: documents.isoDate(p.invoice_date),
    po_number: s(p.po_number, 100), order_number: s(p.order_number, 100), currency: (s(p.currency, 3) || 'INR').toUpperCase(), grand_total: documents.num(p.grand_total),
    subtotal: documents.num(p.subtotal), tax_total: documents.num(p.tax_total), location_id: Number(p.location_id) || null,
    // The stock the laptops go into (written to Machine Name, as the register does), so New Joinees can offer them.
    stock_site: Object.prototype.hasOwnProperty.call(stockSites.STOCK_CODES, p.stock_site) ? p.stock_site : null,
    condition: CONDITIONS.includes(p.condition) ? p.condition : 'New', allow_duplicate_invoice: !!p.allow_duplicate_invoice
  };
  const int = (v, lo, hi) => { const n = documents.num(v); return n === null ? null : (n >= lo && n <= hi ? Math.round(n) : NaN); };
  const laptops = (Array.isArray(p.laptops) ? p.laptops : []).filter(L => L && !L.skip).map(L => ({
    brand: s(L.brand, 150), model_name: s(L.model_name, 100), model_number: s(L.model_number, 100), description: s(L.description),
    quantity: Math.round(Number(L.quantity) || 0), unit_cost: documents.num(L.unit_cost),
    warranty_months: int(L.warranty_months, 0, 120),
    processor: s(L.processor, 150), cores: int(L.cores, 1, 128), ram_gb: int(L.ram_gb, 1, 1024), storage: s(L.storage, 100), os: s(L.os, 100),
    serials: [...new Set((Array.isArray(L.serials) ? L.serials : String(L.serials || '').split(/[\n,;]+/))
      .map(documents.cleanSerial).filter(Boolean).map(t => t.toUpperCase()))]
  }));
  return { head, laptops };
}

function validate(head, laptops) {
  const errors = [];
  if (!laptops.length) errors.push('There is no laptop to save: only laptops are added as assets.');
  if (!head.invoice_date) errors.push('Enter the invoice date (YYYY-MM-DD).');
  laptops.forEach((L, i) => {
    const n = laptops.length > 1 ? `Laptop ${i + 1}` : 'Laptop';
    if (!L.model_name) errors.push(`${n}: enter the model name.`);
    if (!(L.quantity >= 1 && L.quantity <= 1000)) errors.push(`${n}: quantity must be 1 to 1000.`);
    if (L.serials.length > L.quantity) errors.push(`${n}: ${L.serials.length} service tags for quantity ${L.quantity}.`);
    if (L.unit_cost !== null && L.unit_cost < 0) errors.push(`${n}: the cost can't be negative.`);
    if (Number.isNaN(L.warranty_months)) errors.push(`${n}: warranty must be 0 to 120 months.`);
    if (Number.isNaN(L.cores)) errors.push(`${n}: cores must be 1 to 128.`);
    if (Number.isNaN(L.ram_gb)) errors.push(`${n}: RAM must be 1 to 1024 GB.`);
  });
  const all = laptops.flatMap(L => L.serials.map(x => x.toLowerCase()));
  const dup = all.filter((x, i) => all.indexOf(x) !== i);
  if (dup.length) errors.push(`Service tags entered twice: ${[...new Set(dup)].join(', ').toUpperCase()}.`);
  return errors;
}

// How many fields the person changed from what the AI read (for the accuracy figure in Settings > AI).
function corrections(ai, head, laptops) {
  if (!ai || ai.manual) return null;
  let checked = 0, changed = 0;
  const cmp = (a, b) => { checked++; if (String(a ?? '').trim().toLowerCase() !== String(b ?? '').trim().toLowerCase()) changed++; };
  cmp(ai.vendor && ai.vendor.value, head.vendor); cmp(ai.invoice_number && ai.invoice_number.value, head.invoice_number);
  cmp(ai.invoice_date && ai.invoice_date.value, head.invoice_date);
  const aiLaptops = ai.laptops || [];
  laptops.forEach((L, i) => {
    const a = aiLaptops[i];
    if (!a) { changed += 5; checked += 5; return; }
    cmp(a.brand.value, L.brand); cmp(a.model_name.value, L.model_name); cmp(a.model_number.value, L.model_number); cmp(a.quantity.value, L.quantity);
    cmp((a.service_tags.value || []).join(','), L.serials.join(','));
  });
  return { checked, changed };
}

// ---------------- laptop models ----------------
// The register's model list ("XPS 13 9305", "Dell Pro 14 PC14250"...). A laptop is linked to an
// existing model when its name + number match one (ignoring case, spaces, punctuation, the word
// "Type" and a leading brand: "Lenovo-Thinkpad-L14 GEN2 Type-20X1" = "ThinkPad L14 Gen 2 20X1"),
// else a new model is added.
const normModel = (brand, name) => {
  let k = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const b = String(brand || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (b && k.startsWith(b + ' ')) k = k.slice(b.length + 1);
  return k.split(' ').filter(w => w && w !== 'type').join('');
};
async function laptopModels() {
  return db.query(`SELECT am.id, am.name, am.model_number, mf.name AS brand FROM asset_models am LEFT JOIN manufacturers mf ON mf.id = am.manufacturer_id
    WHERE am.deleted_at IS NULL ORDER BY am.id`);
}
function findModel(models, brand, name, number) {
  const want = normModel(brand, documents.fullModel(name, number));
  if (!want) return null;
  const b = String(brand || '').toLowerCase();
  return models.find(m => (!b || !m.brand || m.brand.toLowerCase() === b)
    && (normModel(m.brand || brand, m.name) === want || normModel(m.brand || brand, m.model_number) === want)) || null;
}
async function modelFor(models, L, makerId, categoryId) {
  const hit = findModel(models, L.brand, L.model_name, L.model_number);
  if (hit) return { id: hit.id, name: hit.name, created: false };
  const name = documents.fullModel(L.model_name, L.model_number).slice(0, 255);
  const number = (L.model_number || name).slice(0, 100);
  const row = await db.get(`INSERT INTO asset_models (name, model_number, manufacturer_id, category_id, default_warranty_months) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (name, model_number) DO NOTHING RETURNING id`, [name, number, makerId, categoryId, L.warranty_months]);
  const id = row ? row.id : (await db.get('SELECT id FROM asset_models WHERE name = $1 AND model_number = $2', [name, number])).id;
  models.push({ id, name, model_number: number, brand: L.brand });
  return { id, name, created: !!row };
}

async function saveInvoice(id, index, payload, user) {
  const row = await db.get('SELECT * FROM ai_doc_extractions WHERE id = $1', [id]);
  if (!row || row.kind !== 'invoice') throw new HttpError('Upload not found.', 404);
  if (!['ready', 'saved'].includes(row.status)) throw new HttpError('This file is not ready to save.', 409);
  const idx = Number(index) || 0;
  const done = (row.result && row.result.invoices) || {};
  if (done[idx]) throw new HttpError('This invoice was already saved.', 409);
  const { head, laptops } = cleanPayload(payload || {});
  const errors = validate(head, laptops);
  const dup = await duplicates({ invoiceNumbers: [head.invoice_number], serials: laptops.flatMap(L => L.serials) });
  const taken = Object.entries(dup.serials).map(([sn, a]) => `${sn.toUpperCase()} (${a.deleted ? 'a deleted asset' : a.asset_tag})`);
  if (taken.length) errors.push(`Service tags already in the inventory: ${taken.join(', ')}. Remove or correct them.`);
  if (head.invoice_number && dup.invoices[head.invoice_number.toLowerCase()] && !head.allow_duplicate_invoice) {
    errors.push(`Invoice ${head.invoice_number} is already recorded: tick "Save anyway" if this is a different invoice with the same number.`);
  }
  if (errors.length) throw Object.assign(new HttpError(errors.join(' '), 422), { errors });

  const laptopCat = await refs.categoryId('Laptop');
  const vendorId = head.vendor ? await refs.supplierId(head.vendor) : null;
  const totalUnits = laptops.reduce((n, L) => n + L.quantity, 0);
  const proc = await db.get(`INSERT INTO procurement_records (po_number, invoice_number, vendor_id, purchase_date, total_amount, currency, invoice_file_path, notes, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
  [head.po_number || null, head.invoice_number || null, vendorId, head.invoice_date, head.grand_total, head.currency, row.file_path || null,
    `Added by AI Invoice Upload (document #${row.id}${row.model ? `, read by ${row.model}` : ''}); reviewed and saved by ${user ? user.name : 'someone'}. ${totalUnits} laptop(s).`,
    user ? user.id : null]);

  const created = [], newModels = [];
  let pendingCount = 0;
  const models = await laptopModels();
  // Into a site's stock from today (local date, day first in Machine Name, as the register writes it).
  const now = new Date();
  const stockedOn = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const machine = head.stock_site ? stockSites.machineNameFor(head.stock_site, stockedOn) : '';
  try {
    for (const L of laptops) {
      const makerId = L.brand ? await refs.manufacturerId(L.brand) : null;
      const model = await modelFor(models, L, makerId, laptopCat);
      if (model.created) newModels.push(model.name);
      const full = documents.fullModel(L.model_name, L.model_number);
      const name = L.brand && !full.toLowerCase().startsWith(L.brand.toLowerCase()) ? `${L.brand} ${full}` : full;
      const expiry = addMonths(head.invoice_date, L.warranty_months);
      for (let u = 0; u < L.quantity; u++) {
        const pending = !L.serials[u];
        const data = {
          name, category_id: laptopCat, asset_model_id: model.id, manufacturer_id: makerId, supplier_id: vendorId, procurement_id: proc.id,
          location_id: head.location_id, serial_number: L.serials[u] || '', model_number: L.model_number || full, purchase_date: head.invoice_date,
          purchase_cost: L.unit_cost === null ? '' : L.unit_cost, warranty_expiry: expiry,
          notes: `From invoice ${head.invoice_number || '(no number)'}${head.vendor ? ` from ${head.vendor}` : ''}, added by AI Invoice Upload and checked by ${user ? user.name : 'someone'}.`
            + (pending ? ' Service tag pending: add it when the laptop is unpacked.' : ''),
          // The same fields the register's other laptops carry.
          'cf_Asset Type': 'Computing', 'cf_Parent Asset Type': 'Computing', 'cf_Client Provided Asset': 'No',
          'cf_Invoice No.': head.invoice_number, 'cf_Vendor Name': head.vendor, 'cf_PO #': head.po_number, 'cf_Order No.': head.order_number,
          'cf_Warranty Start Date': head.invoice_date, 'cf_Warranty (months)': L.warranty_months === null ? '' : String(L.warranty_months),
          cf_Processor: L.processor, 'cf_No of Cores': L.cores === null ? '' : String(L.cores), 'cf_RAM Size (GB)': L.ram_gb === null ? '' : String(L.ram_gb),
          cf_Storage: L.storage, 'cf_OEM OS': L.os,
          // A unit the invoice lists without its service tag (shown on the asset page until a serial is entered).
          'cf_Service Tag Status': pending ? 'Pending' : '',
          'cf_Machine Name': machine
        };
        for (const k of Object.keys(data)) if (k.startsWith('cf_') && !data[k]) delete data[k];
        const assetId = await assets.registerAsset(data, user);
        created.push(assetId);
        if (pending) pendingCount++;
      }
    }
    if (created.length) await db.run('UPDATE assets SET condition_grade = $1 WHERE id = ANY($2::int[])', [head.condition, created]);
  } catch (err) {
    await saveDetails(proc.id, row, idx, head, vendorId, created.length, pendingCount, user);
    await finish(row, idx, { procurement_id: proc.id, asset_ids: created, partial: true }, payload, head, laptops, user);
    throw new HttpError(`Stopped after ${created.length} of ${totalUnits} laptops: ${err.message}`, err.status || 500);
  }
  await saveDetails(proc.id, row, idx, head, vendorId, created.length, pendingCount, user);
  const fix = await finish(row, idx, { procurement_id: proc.id, asset_ids: created }, payload, head, laptops, user);
  await audit.log(user ? user.id : null, 'AI_INVOICE_SAVED',
    `Invoice ${head.invoice_number || '(no number)'}${head.vendor ? ` from ${head.vendor}` : ''}: ${created.length} laptop(s) created from AI document #${row.id}`
    + `${newModels.length ? `, new model(s) ${newModels.join(', ')}` : ''}`
    + `${pendingCount ? `, ${pendingCount} with service tag pending` : ''}`
    + `${machine ? `, into ${head.stock_site} stock (Machine Name "${machine}")` : ''}`
    + `${fix ? `, ${fix.changed} of ${fix.checked} AI fields corrected` : ' (entered by hand)'}. Procurement #${proc.id}.`);
  const tags = await db.query('SELECT id, asset_tag, serial_number FROM assets WHERE id = ANY($1::int[]) ORDER BY id', [created]);
  return { procurement_id: proc.id, assets: tags, new_models: newModels, tags_pending: pendingCount, stock_site: head.stock_site, machine_name: machine || null };
}

// The invoice's own record (invoice_details), next to the procurement record: totals, purchase location,
// the file and what the AI read before the person's corrections. A database that isn't migrated yet
// (no invoice_details table) still saves the laptops.
async function saveDetails(procId, row, idx, head, vendorId, units, pending, user) {
  const manual = !!(row.extracted && row.extracted.manual);
  const raw = !manual && row.extracted && row.extracted.invoices ? row.extracted.invoices[idx] || null : null;
  await db.run(`INSERT INTO invoice_details (procurement_id, extraction_id, invoice_index, invoice_number, vendor_name, supplier_id, invoice_date, po_number, order_number,
      location_id, currency, subtotal, tax_total, grand_total, units, tags_pending, file_path, raw_json, source, uploaded_by, saved_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20, $21)
    ON CONFLICT (procurement_id) DO UPDATE SET units = EXCLUDED.units, tags_pending = EXCLUDED.tags_pending`,
  [procId, row.id, idx, head.invoice_number || null, head.vendor || null, vendorId, head.invoice_date, head.po_number || null, head.order_number || null,
    head.location_id, head.currency, head.subtotal, head.tax_total, head.grand_total, units, pending, row.file_path || null,
    raw ? JSON.stringify(raw) : null, manual ? 'manual' : 'ai', row.created_by || null, user ? user.id : null])
    .catch(err => logger.warning(`Invoice details not recorded for procurement #${procId}: ${err.message}`));
}

// The invoice an asset came from, for its page (null when it has none): the invoice details when the
// invoice was saved through AI Invoice Upload, else the plain procurement record; the date the asset
// entered the inventory (its first stock movement); whether its service tag is still pending.
async function forAsset(asset) {
  if (!asset || !asset.procurement_id) return null;
  const d = await db.get(`SELECT d.id, d.procurement_id, d.extraction_id, d.invoice_number, d.vendor_name, TO_CHAR(d.invoice_date, 'YYYY-MM-DD') AS invoice_date,
        d.po_number, d.order_number, d.currency, d.subtotal, d.tax_total, d.grand_total, d.units, d.tags_pending, d.file_path, d.source,
        d.raw_json->'confidence' AS ai_confidence, jsonb_array_length(COALESCE(d.raw_json->'checks', '[]'::jsonb)) AS ai_checks,
        TO_CHAR(d.created_at, 'YYYY-MM-DD') AS saved_on, l.name AS location_name, u.name AS uploaded_by_name, s.name AS saved_by_name
      FROM invoice_details d LEFT JOIN locations l ON l.id = d.location_id LEFT JOIN users u ON u.id = d.uploaded_by LEFT JOIN users s ON s.id = d.saved_by
     WHERE d.procurement_id = $1`, [asset.procurement_id]).catch(() => null);
  const p = d ? null : await db.get(`SELECT p.id AS procurement_id, p.invoice_number, p.po_number, TO_CHAR(p.purchase_date, 'YYYY-MM-DD') AS invoice_date,
        p.total_amount AS grand_total, p.currency, p.invoice_file_path AS file_path, sp.name AS vendor_name
      FROM procurement_records p LEFT JOIN suppliers sp ON sp.id = p.vendor_id WHERE p.id = $1 AND p.deleted_at IS NULL`, [asset.procurement_id]);
  const inv = d || (p ? { ...p, source: 'procurement' } : null);
  if (!inv) return null;
  const entered = await db.get(`SELECT TO_CHAR(MIN(created_at), 'YYYY-MM-DD') AS at FROM stock_movements WHERE module_key = 'assets' AND item_id = $1`, [asset.id]).catch(() => null);
  const cf = asset.custom_fields_data && typeof asset.custom_fields_data === 'object' ? asset.custom_fields_data : {};
  const others = await db.get('SELECT COUNT(*)::int AS n FROM assets WHERE procurement_id = $1 AND deleted_at IS NULL', [asset.procurement_id]);
  return {
    ...inv,
    entered_inventory: (entered && entered.at) || (asset.created_at ? new Date(asset.created_at).toISOString().slice(0, 10) : null),
    tag_pending: !asset.serial_number && cf['Service Tag Status'] === 'Pending',
    assets_on_invoice: others ? others.n : null
  };
}

async function finish(row, idx, result, payload, head, laptops, user) {
  const ai = row.extracted && row.extracted.invoices ? row.extracted.invoices[idx] : null;
  const fix = corrections(ai, head, laptops);
  const invoices = { ...((row.result && row.result.invoices) || {}), [idx]: result };
  const total = row.extracted && row.extracted.invoices ? row.extracted.invoices.length : 1;
  const allIds = Object.values(invoices).flatMap(r => r.asset_ids || []);
  const final = { ...((row.final && typeof row.final === 'object') ? row.final : {}), [idx]: { ...payload, corrections: fix } };
  delete final[idx]._csrf;
  await db.run(`UPDATE ai_doc_extractions SET final = $2::jsonb, result = $3::jsonb, status = $4, saved_by = $5, saved_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [row.id, JSON.stringify(final), JSON.stringify({ invoices, asset_ids: allIds }), Object.keys(invoices).length >= total ? 'saved' : 'ready', user ? user.id : null]);
  return fix;
}

async function discard(id, user) {
  const r = await db.get(`UPDATE ai_doc_extractions SET status = 'discarded' WHERE id = $1 AND status IN ('ready', 'failed') RETURNING file_name`, [id]);
  if (!r) throw new HttpError('Only an unsaved file can be discarded.', 409);
  await audit.log(user ? user.id : null, 'AI_DOC_DISCARDED', `AI document #${id} (${r.file_name}) discarded without saving.`);
}

// Accuracy and usage for Settings > AI.
async function stats() {
  const r = await db.get(`SELECT COUNT(*)::int AS docs,
      COUNT(*) FILTER (WHERE status = 'saved')::int AS saved,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
      COALESCE(SUM(jsonb_array_length(COALESCE(result->'asset_ids', '[]'::jsonb))), 0)::int AS assets,
      COALESCE(SUM((usage->>'input_tokens')::bigint), 0)::bigint AS input_tokens,
      COALESCE(SUM((usage->>'output_tokens')::bigint), 0)::bigint AS output_tokens
    FROM ai_doc_extractions WHERE created_at >= CURRENT_DATE - 30`).catch(() => null);
  const f = await db.query(`SELECT value FROM ai_doc_extractions d, jsonb_each(COALESCE(d.final, '{}'::jsonb)) WHERE d.status = 'saved'`).catch(() => []);
  let checked = 0, changed = 0;
  for (const x of f) if (x.value && x.value.corrections) { checked += x.value.corrections.checked; changed += x.value.corrections.changed; }
  return { ...(r || {}), checked, changed, accuracy: checked ? Math.round((1 - changed / checked) * 100) : null };
}

module.exports = { DIR, CONDITIONS, forAsset, laptopModels, findModel, upload, manual, retry, discard, batch, recent, saveInvoice, duplicates, stats, recoverInterrupted, processOne, waitIdle, addMonths, cleanPayload, validate };
