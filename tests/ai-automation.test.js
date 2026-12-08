// AI automation through the real app with a fake Claude (no API key, no cost): invoice upload →
// review → one laptop asset per service tag (other lines are not assets), model linking, duplicates and low-confidence flags,
// the invoice details record and asset-page card, units saved as Service tag pending, a switched-off feature; Green Recycle from a
// certificate; bulk CSV add / update; condition-based aging (oldest first) and its actions; the
// issue dropdown with Others; the dashboard, briefing, alerts, Claude settings, the simplified menu
// and the sign-in landing page. Also the offline helpers (categories, dates, invoice checks).
// Needs a test database: node tools/setup-test-db.js (skipped without one).
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const PASSWORD = 'Aia-Test-Pass-2026!';
const STAMP = String(Date.now()).slice(-7);
const INV = `AIA-INV-${STAMP}`;
const SN1 = `AIASN1${STAMP}`;
const SN2 = `AIASN2${STAMP}`;
const SN3 = `AIASN3${STAMP}`;
const SN4 = `AIASN4${STAMP}`;
const v = (value, confidence = 0.95) => ({ value, confidence });
const monthsAgo = n => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };
const today = () => new Date().toISOString().slice(0, 10);

// ---------------- offline helpers ----------------
test('categories from item names, dates and invoice checks', () => {
  const { categorize } = require('../src/ai/automation/categorize');
  const documents = require('../src/ai/automation/documents');
  assert.equal(categorize('Dell Latitude 5440').name, 'Laptop');
  assert.equal(categorize('Dell P2422H 24 inch Monitor').name, 'Monitor');
  assert.equal(categorize('Apple iPhone 15 128GB').name, 'Mobile Device');
  assert.equal(categorize('Logitech M100 Mouse').name, 'Accessory');
  assert.equal(documents.isoDate('15/04/2026'), '2026-04-15');
  assert.equal(documents.isoDate('15 Apr 2026'), '2026-04-15');
  assert.equal(documents.isoDate('2026-02-30'), null);
  assert.equal(documents.cleanSerial('S/N: PF3ABC12'), 'PF3ABC12');
  // The API refuses a structured-output schema with more than 16 nullable (union) parameters.
  for (const schema of [documents.INVOICE_SCHEMA, documents.RECYCLE_SCHEMA]) assert.ok(documents.unionCount(schema) <= documents.MAX_UNIONS);
  // It also refuses a schema whose grammar is too large: a {value, confidence} object per field (about
  // 30 objects) was rejected, so invoice values are plain with one confidence per invoice / laptop.
  const objects = o => (o && typeof o === 'object' ? Object.values(o).reduce((n, x) => n + objects(x), o.type === 'object' ? 1 : 0) : 0);
  assert.ok(objects(documents.INVOICE_SCHEMA) <= 6, `invoice schema has ${objects(documents.INVOICE_SCHEMA)} objects`);
  assert.equal(documents.cleanInvoices({ invoices: [{ vendor: '', laptops: [], other_lines: [] }] }).invoices[0].vendor.value, null, '"" means not found');
  assert.equal(documents.fullModel('XPS 13', 'DX13260'), 'XPS 13 DX13260');
  assert.equal(documents.fullModel('XPS 13 DX13260', 'DX13260'), 'XPS 13 DX13260', 'the number is not repeated');

  const lap = (o = {}) => ({ description: 'ThinkPad E14', brand: 'Lenovo', model_name: 'ThinkPad E14', model_number: '21JK', quantity: 3, unit_price: 10000,
    tax: 1800, line_total: 31800, warranty_months: 36, warranty_text: '3 Years Warranty', processor: 'Intel Core i5-1335U', cores: 10, ram_gb: 16,
    storage: '512 GB SSD', os: 'Windows 11 Pro', service_tags: ['sn-aaa1', 'S/N SN-AAA2'], confidence: 0.9, unsure: [], ...o });
  const out = documents.cleanInvoices({ document_type: 'invoice', notes: '', invoices: [{
    vendor: 'Acme', invoice_number: '', invoice_date: '2026-04-15', po_number: '', order_number: '', currency: 'inr',
    subtotal: null, tax_total: 1800, grand_total: 99999, confidence: 0.95, unsure: ['vendor'], laptops: [lap({ unsure: ['service_tags'] })],
    other_lines: [{ description: 'Laptop bag', kind: 'accessory', quantity: 3, line_total: 1500, for_laptop: -1 }]
  }] });
  const inv = out.invoices[0];
  assert.equal(inv.currency.value, 'INR');
  assert.equal(inv.laptops[0].unit_cost.value, 10600, 'unit price plus its share of the line tax');
  assert.deepEqual(inv.laptops[0].service_tags.value, ['SN-AAA1', 'SN-AAA2'], 'labels removed, upper case');
  assert.equal(inv.other_lines[0].kind, 'accessory');
  assert.ok(inv.low.includes('vendor'), 'a field Claude is unsure of is flagged');
  assert.ok(inv.low.includes('laptops.0.service_tags'));
  assert.equal(inv.invoice_date.confidence, 0.95, 'other fields get the overall confidence');
  assert.equal(inv.invoice_number.confidence, 0, 'an empty field has none');
  const msgs = inv.checks.map(c => c.message).join(' | ');
  assert.match(msgs, /No invoice number/);
  assert.match(msgs, /2 of 3 service tags/);
  assert.match(msgs, /don't add up/);

  // A Dell configured laptop: support lines priced separately, tax only as an invoice total.
  const dell = documents.cleanInvoices({ invoices: [{
    vendor: 'Dell', invoice_number: 'X1', invoice_date: '2026-11-12', po_number: '', order_number: 'ORD1', currency: 'USD',
    subtotal: 7595.96, tax_total: 503.25, grand_total: 8099.21, confidence: 0.95, unsure: [],
    laptops: [lap({ brand: 'Dell', model_name: 'XPS 13', model_number: 'DX13260', quantity: 4, unit_price: 1509.99, tax: null, line_total: 6039.96,
      service_tags: ['149BGP4', '14BBGP4', '14CBGP4', '338-CWPP'] })],
    other_lines: [476, 660, 332, 88].map(t => ({ description: 'ProSupport Plus', kind: 'service', quantity: 4, line_total: t, for_laptop: 0 }))
      .concat([{ description: '16GB LPDDR5x', kind: 'component', quantity: 4, line_total: null, for_laptop: 0 }])
  }] }).invoices[0];
  assert.equal(dell.order_number.value, 'ORD1');
  assert.deepEqual(dell.laptops[0].unit_cost.parts, { price: 1509.99, addons: 389, tax: 125.81, tax_from: 'invoice' });
  assert.equal(dell.laptops[0].unit_cost.value, 2024.8, 'price + its support lines + its share of the tax (4 x = the invoice total)');
  const dmsgs = dell.checks.map(c => c.message).join(' | ');
  assert.match(dmsgs, /338-CWPP does not look like a service tag/);
  assert.doesNotMatch(dmsgs, /don't add up/);

  const none = documents.cleanInvoices({ invoices: [{ vendor: 'X', invoice_number: 'N1', invoice_date: '2026-11-12', po_number: '', order_number: '', currency: 'INR',
    subtotal: null, tax_total: null, grand_total: null, confidence: 0.9, unsure: [], laptops: [],
    other_lines: [{ description: 'Dell P2422H Monitor', kind: 'other_device', quantity: 2, line_total: 28000, for_laptop: -1 }] }] }).invoices[0];
  assert.match(none.checks.map(c => c.message).join(' '), /No laptops found/);
});

// ---------------- through the app ----------------
function fakeClaude() {
  const calls = [];
  const replies = { invoice: null, recycle: null, text: '- OK' };
  const respond = async body => {
    calls.push(body);
    const schema = body.output_config && body.output_config.format && body.output_config.format.schema;
    const data = schema ? (schema.properties.certificates ? replies.recycle : replies.invoice) : null;
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: data ? JSON.stringify(data) : replies.text }],
      usage: { input_tokens: 1200, output_tokens: 300 } };
  };
  const stream = body => ({ finalMessage: () => respond(body) });
  return { calls, replies, client: { messages: { stream }, beta: { messages: { stream } } } };
}

// JSON / multipart requests with the Browser's cookies.
async function send(browser, method, url, { json, form } = {}) {
  const headers = { cookie: [...browser.cookies].map(([k, x]) => `${k}=${x}`).join('; '), accept: 'application/json' };
  let body;
  if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(browser.base + url, { method, headers, body, redirect: 'manual' });
  for (const c of res.headers.getSetCookie()) { const kv = c.split(';')[0]; const i = kv.indexOf('='); browser.cookies.set(kv.slice(0, i), kv.slice(i + 1)); }
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch (_) { data = null; }
  return { status: res.status, location: res.headers.get('location'), text, data };
}

async function cleanup(db, publicDir) {
  const ids = `SELECT id FROM assets WHERE serial_number LIKE 'AIA%' OR asset_tag LIKE 'AIA-%' OR custom_fields_data->>'Invoice No.' LIKE 'AIA-%' OR name LIKE 'AIA %'`;
  await db.run(`DELETE FROM notifications WHERE type IN ('ai_lifecycle_alert', 'repair_faulty', 'repair_risk')`);
  await db.run(`DELETE FROM stock_movements WHERE module_key = 'assets' AND item_id IN (${ids})`);
  await db.run(`DELETE FROM assignments WHERE asset_id IN (${ids})`);
  await db.run(`DELETE FROM assets WHERE id IN (${ids})`);
  await db.run(`DELETE FROM procurement_records WHERE invoice_number LIKE 'AIA-%'`);
  await db.run(`DELETE FROM asset_models WHERE name LIKE 'AIA %' AND NOT EXISTS (SELECT 1 FROM assets WHERE asset_model_id = asset_models.id)`);
  for (const d of await db.query(`SELECT file_path FROM ai_doc_extractions WHERE file_name LIKE 'aia-%'`)) {
    if (d.file_path) fs.rmSync(path.join(publicDir, d.file_path.replace(/^\/+/, '')), { force: true });
  }
  await db.run(`DELETE FROM ai_doc_extractions WHERE file_name LIKE 'aia-%' OR created_by IN (SELECT id FROM users WHERE email LIKE 'aia-%@hams.test')`);
  await db.run(`DELETE FROM issue_types WHERE name LIKE 'AIA %'`);
  await db.run(`DELETE FROM suppliers WHERE name LIKE 'AIA %'`);
  await db.run(`DELETE FROM settings WHERE group_key = 'ai' AND (setting_key IN ('briefing', 'alerts_last_run', 'claude_model', 'claude_effort', 'aging_life') OR setting_key LIKE 'feature_%')`);
  await db.run(`DELETE FROM ai_usage_log WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'aia-%@hams.test')`);
  await require('../src/services/settingsService').loadSettings();
  await db.run(`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'aia-%@hams.test')`);
  await db.run(`DELETE FROM users WHERE email LIKE 'aia-%@hams.test'`);
}

test('AI automation end to end', async t => {
  const why = await env.unavailable();
  if (why) return t.skip(why);
  const db = require('../src/core/db');
  const { publicDir } = require('../src/config');
  const claude = require('../src/ai/llm/claude');
  const invoices = require('../src/ai/automation/invoices');
  const aging = require('../src/ai/automation/aging');
  const overview = require('../src/ai/automation/overview');
  const issues = require('../src/services/repairs/issues');
  const fake = fakeClaude();
  claude._setClient(fake.client);
  await cleanup(db, publicDir);
  const app = await env.startApp();
  t.after(async () => {
    claude._setClient(null);
    await invoices.waitIdle();
    await cleanup(db, publicDir);
    await app.close();
    await db.pool.end();
  });

  const admin = await env.ensureUser({ email: 'aia-admin@hams.test', name: 'AIA Admin', role: 'super_admin', password: PASSWORD });
  await env.ensureUser({ email: 'aia-employee@hams.test', name: 'AIA Employee', role: 'employee', password: PASSWORD });
  const browser = new env.Browser(app.base);
  const landing = await browser.login('aia-admin@hams.test', PASSWORD);
  assert.match(landing.location, /\/ai\/overview$/, 'staff land on the AI Dashboard');
  const csrf = await browser.csrf('/ai/invoices');

  const pdf = Buffer.from(`%PDF-1.4\n% AIA test invoice ${STAMP}\n%%EOF\n`);
  const uploadPdf = async (url, name, buf = pdf) => {
    const fd = new FormData();
    fd.append('_csrf', csrf);
    fd.append('files', new Blob([buf], { type: 'application/pdf' }), name);
    return send(browser, 'POST', url, { form: fd });
  };
  const invoiceAssets = () => db.query(`SELECT a.*, c.name AS category FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id
    WHERE a.custom_fields_data->>'Invoice No.' = $1 AND a.deleted_at IS NULL ORDER BY a.id`, [INV]);

  await t.test('invoice: read, review, save one laptop per service tag', async () => {
    const lenovo = { id: await require('../src/ai/automation/refs').manufacturerId('Lenovo') };
    const existing = await db.get(`INSERT INTO asset_models (name, model_number, manufacturer_id) VALUES ('AIA Matched 15', 'AIA Matched 15', $1) RETURNING id`, [lenovo.id]);
    const laptop = (o = {}) => ({ description: 'Lenovo AIA Book 14 21JK', brand: 'Lenovo', model_name: 'AIA Book 14', model_number: '21JK', quantity: 2, unit_price: 60000,
      tax: 10800, line_total: 130800, warranty_months: 36, warranty_text: '3 Years Premier Support', processor: 'Intel Core i5-1335U', cores: 10, ram_gb: 16,
      storage: '512 GB SSD', os: 'Windows 11 Pro', service_tags: [SN1, SN2], confidence: 0.9, unsure: ['service_tags'], ...o });
    fake.replies.invoice = { document_type: 'invoice', notes: '', invoices: [{
      vendor: 'AIA Test Vendor Pvt Ltd', invoice_number: INV, invoice_date: '15/04/2026', po_number: 'AIA-PO-1', order_number: 'AIA-ORD-1',
      currency: 'INR', subtotal: 212000, tax_total: 19800, grand_total: 231800, confidence: 0.95, unsure: [],
      laptops: [laptop(), laptop({ description: 'AIA Matched 15', model_name: 'AIA Matched 15', model_number: '', quantity: 1, unit_price: 50000, tax: 9000, line_total: 59000,
        service_tags: [SN3], unsure: [] })],
      other_lines: [
        { description: '3 Year Premier Support', kind: 'service', quantity: 2, line_total: null, for_laptop: 0 },
        { description: 'Dell P2422H 24 inch Monitor', kind: 'other_device', quantity: 3, line_total: 42000, for_laptop: -1 }
      ] }] };
    const page = await browser.get('/ai/invoices');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Read with AI') && page.text.includes('Claude ready'));

    const up = await uploadPdf('/ai/invoices/upload', 'aia-invoice.pdf');
    assert.equal(up.status, 302, up.text.slice(0, 300));
    const batch = up.location.match(/batch\/([a-f0-9]{16})$/)[1];
    await invoices.waitIdle();
    assert.equal((await invoiceAssets()).length, 0, 'nothing saved before review');

    const b = (await send(browser, 'GET', `/ai/invoices/batch/${batch}.json`)).data;
    const f = b.files[0];
    assert.equal(f.status, 'ready', f.error || '');
    assert.equal(b.busy, false);
    const inv = f.extracted.invoices[0];
    assert.equal(inv.invoice_date.value, '2026-04-15');
    assert.equal(inv.laptops.length, 2, 'the monitor and the support line are not laptops');
    assert.equal(inv.other_lines.length, 2);
    assert.equal(inv.laptops[0].unit_cost.value, 65400);
    assert.ok(inv.low.includes('laptops.0.service_tags'), 'low-confidence service tags flagged');
    assert.deepEqual(inv.checks, [], 'totals add up');
    assert.equal(fake.calls.at(-1).model, 'claude-opus-5-5');
    assert.equal(fake.calls.at(-1).messages[0].content[0].type, 'document', 'the PDF is sent as a document block');
    const view = await browser.get(`/ai/invoices/batch/${batch}`);
    assert.equal(view.status, 200);
    assert.ok(view.text.includes('AIA Matched 15') && view.text.includes('This is a laptop'), 'the model list and the other lines are on the page');

    const specs = { processor: 'Intel Core i5-1335U', cores: 10, ram_gb: 16, storage: '512 GB SSD', os: 'Windows 11 Pro' };
    const body = { _csrf: csrf, vendor: 'AIA Test Vendor Pvt Ltd', invoice_number: INV, invoice_date: '2026-04-15', po_number: 'AIA-PO-1', order_number: 'AIA-ORD-1', currency: 'INR',
      grand_total: 231800, subtotal: 212000, tax_total: 19800, location_id: '', condition: 'New',
      laptops: [
        { brand: 'Lenovo', model_name: 'AIA Book 14', model_number: '21JK', quantity: 2, unit_cost: 65400, warranty_months: 36, ...specs, serials: [SN1, SN2.toLowerCase()] },
        { brand: 'Lenovo', model_name: 'aia matched 15', model_number: '', quantity: 1, unit_cost: 59000, warranty_months: 12, ...specs, serials: [SN3] }
      ] };
    const bad = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: { ...body, invoice_date: '' } });
    assert.equal(bad.status, 422);
    assert.match(bad.data.error, /invoice date/);
    const noModel = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: { ...body, laptops: [{ ...body.laptops[0], model_name: '' }] } });
    assert.ok(noModel.data.errors.some(e => /model name/.test(e)));
    const empty = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: { ...body, laptops: [] } });
    assert.ok(empty.data.errors.some(e => /only laptops/.test(e)));

    const saved = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: body });
    assert.equal(saved.status, 200, saved.text.slice(0, 300));
    assert.equal(saved.data.assets.length, 3, 'quantity 2 + 1 = 3 laptops; the monitor is not added');
    assert.deepEqual(saved.data.new_models, ['AIA Book 14 21JK']);
    const rows = await invoiceAssets();
    assert.equal(rows.length, 3);
    assert.ok(rows.every(r => r.category === 'Laptop'));
    assert.deepEqual(rows.map(r => r.serial_number).sort(), [SN1, SN2, SN3].sort(), 'one asset per service tag, upper case');
    const book = rows.filter(r => r.serial_number !== SN3);
    const model = await db.get('SELECT * FROM asset_models WHERE id = $1', [book[0].asset_model_id]);
    assert.equal(model.name, 'AIA Book 14 21JK', 'a new model: name + number');
    assert.equal(model.model_number, '21JK');
    assert.equal(model.manufacturer_id, lenovo.id);
    assert.ok(book.every(r => r.asset_model_id === model.id && r.model_number === '21JK' && r.name === 'Lenovo AIA Book 14 21JK'));
    assert.equal(rows.find(r => r.serial_number === SN3).asset_model_id, existing.id, 'an existing model is reused (case and spacing ignored)');
    assert.equal(book[0].warranty_expiry.toISOString().slice(0, 10), '2029-04-15', '36 months from the invoice date');
    assert.equal(Number(book[0].purchase_cost), 65400);
    const cf = book[0].custom_fields_data;
    assert.deepEqual([cf.Processor, cf['No of Cores'], cf['RAM Size (GB)'], cf.Storage, cf['OEM OS']], ['Intel Core i5-1335U', '10', '16', '512 GB SSD', 'Windows 11 Pro']);
    assert.deepEqual([cf['Invoice No.'], cf['PO #'], cf['Order No.'], cf['Vendor Name'], cf['Asset Type']], [INV, 'AIA-PO-1', 'AIA-ORD-1', 'AIA Test Vendor Pvt Ltd', 'Computing']);
    assert.ok(rows.every(r => r.condition_grade === 'New' && r.procurement_id === saved.data.procurement_id));
    const proc = await db.get('SELECT * FROM procurement_records WHERE id = $1', [saved.data.procurement_id]);
    assert.equal(proc.invoice_number, INV);
    const det = await db.get('SELECT * FROM invoice_details WHERE procurement_id = $1', [proc.id]);
    assert.ok(det, 'invoice details recorded next to the procurement record');
    assert.deepEqual([det.extraction_id, det.invoice_number, det.vendor_name, det.source, det.units, det.tags_pending], [f.id, INV, 'AIA Test Vendor Pvt Ltd', 'ai', 3, 0]);
    assert.deepEqual([Number(det.subtotal), Number(det.tax_total), Number(det.grand_total), det.order_number], [212000, 19800, 231800, 'AIA-ORD-1']);
    assert.equal(det.raw_json.invoice_number.value, INV, 'what the AI read, kept as read');
    assert.equal(det.file_path, (await db.get('SELECT file_path FROM ai_doc_extractions WHERE id = $1', [f.id])).file_path);
    const use = await db.get(`SELECT * FROM ai_usage_log WHERE feature = 'invoice' AND user_id = $1 ORDER BY id DESC LIMIT 1`, [admin.id]);
    assert.ok(use && use.ok && use.input_tokens === 1200, 'the read is in the AI usage log');
    assert.equal((await db.get('SELECT status FROM ai_doc_extractions WHERE id = $1', [f.id])).status, 'saved');
    assert.ok(await db.get(`SELECT 1 FROM activity_logs WHERE action = 'AI_INVOICE_SAVED' AND description LIKE $1 AND description LIKE '%new model(s) AIA Book 14 21JK%'`, [`%${INV}%`]), 'logged');
    const shown = await browser.get(`/assets/${book[0].id}`);
    assert.ok(shown.text.includes('Serial / Service Tag') && shown.text.includes('Model Number'), 'the asset page shows the service tag and model number');
    assert.ok(shown.text.includes('Purchase invoice') && shown.text.includes('Entered inventory') && shown.text.includes('INR 2,31,800.00'), 'the invoice card is on the asset page');
    assert.ok(!shown.text.includes('Service tag pending.'), 'it has its service tag');
    const again = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: body });
    assert.equal(again.status, 409, 'an invoice saves once');
  });

  await t.test('invoice: duplicates are flagged and blocked', async () => {
    const up = await uploadPdf('/ai/invoices/upload', 'aia-invoice-again.pdf');
    const batch = up.location.match(/batch\/([a-f0-9]{16})$/)[1];
    await invoices.waitIdle();
    const f = (await send(browser, 'GET', `/ai/invoices/batch/${batch}.json`)).data.files[0];
    assert.ok(f.duplicates.invoices[INV.toLowerCase()], 'same invoice number');
    assert.ok(f.duplicates.serials[SN1.toLowerCase()], 'same serial number');
    assert.ok(f.duplicates.file, 'same file already saved');
    const r = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: { _csrf: csrf, invoice_number: INV, invoice_date: '2026-04-15', vendor: 'AIA Test Vendor Pvt Ltd',
      allow_duplicate_invoice: true, laptops: [{ brand: 'Lenovo', model_name: 'AIA Book 14', model_number: '21JK', quantity: 1, serials: [SN1] }] } });
    assert.equal(r.status, 422);
    assert.ok(r.data.errors.some(e => /already in the inventory/.test(e)));
    const nr = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: { _csrf: csrf, invoice_number: INV, invoice_date: '2026-04-15',
      laptops: [{ model_name: 'AIA Spare', quantity: 1 }] } });
    assert.ok(nr.data.errors.some(e => /already recorded/.test(e)), 'a repeated invoice number needs "Save anyway"');
    // A read but unsaved file can be read again (e.g. after Claude misread it).
    const calls = fake.calls.length;
    assert.equal((await send(browser, 'POST', `/ai/invoices/${f.id}/retry`, { json: { _csrf: csrf } })).status, 200);
    await invoices.waitIdle();
    assert.equal(fake.calls.length, calls + 1);
    assert.equal((await db.get('SELECT status FROM ai_doc_extractions WHERE id = $1', [f.id])).status, 'ready');
    assert.equal((await send(browser, 'POST', `/ai/invoices/${f.id}/discard`, { json: { _csrf: csrf } })).status, 200);
    assert.equal((await db.get('SELECT status FROM ai_doc_extractions WHERE id = $1', [f.id])).status, 'discarded');
    assert.equal((await invoiceAssets()).length, 3, 'still 3');
  });

  await t.test('invoice: typed in by hand, and a refused document', async () => {
    const m = await browser.post('/ai/invoices/manual', { _csrf: csrf });
    assert.equal(m.status, 302);
    const batch = m.location.match(/batch\/([a-f0-9]{16})$/)[1];
    const f = (await send(browser, 'GET', `/ai/invoices/batch/${batch}.json`)).data.files[0];
    assert.equal(f.status, 'ready');
    assert.equal(f.extracted.manual, true);
    assert.equal(f.extracted.invoices[0].laptops.length, 1, 'one blank laptop to fill in');
    await db.run(`UPDATE ai_doc_extractions SET file_name = 'aia-manual' WHERE id = $1`, [f.id]);
    // Typed in by hand: 2 laptops, only one service tag known yet.
    const manualInv = `AIA-MAN-${STAMP}`;
    const ms = await send(browser, 'POST', `/ai/invoices/${f.id}/save/0`, { json: { _csrf: csrf, vendor: 'AIA Hand Vendor', invoice_number: manualInv, invoice_date: '2026-05-02',
      currency: 'INR', grand_total: 100000, condition: 'New', laptops: [{ brand: 'Dell', model_name: 'AIA Hand 14', model_number: '', quantity: 2, unit_cost: 50000, serials: [SN4] }] } });
    assert.equal(ms.status, 200, ms.text.slice(0, 300));
    assert.equal(ms.data.assets.length, 2, 'one asset per unit');
    assert.equal(ms.data.tags_pending, 1);
    const handRows = await db.query(`SELECT * FROM assets WHERE custom_fields_data->>'Invoice No.' = $1 ORDER BY id`, [manualInv]);
    const noTag = handRows.find(r => !r.serial_number);
    assert.ok(noTag && handRows.some(r => r.serial_number === SN4));
    assert.equal(noTag.custom_fields_data['Service Tag Status'], 'Pending');
    assert.equal(noTag.status, 'available', 'in stock like the others');
    assert.ok(!handRows.find(r => r.serial_number === SN4).custom_fields_data['Service Tag Status']);
    const hd = await db.get('SELECT * FROM invoice_details WHERE procurement_id = $1', [ms.data.procurement_id]);
    assert.deepEqual([hd.source, hd.units, hd.tags_pending, hd.raw_json], ['manual', 2, 1, null]);
    const pendingPage = await browser.get(`/assets/${noTag.id}`);
    assert.ok(pendingPage.text.includes('Service tag pending.') && pendingPage.text.includes('Entered by hand'), 'the asset page says the tag is pending');

    const saved = fake.client.beta.messages.stream;
    fake.client.beta.messages.stream = body => ({ finalMessage: async () => ({ model: body.model, stop_reason: 'refusal', content: [], usage: {} }) });
    const up = await uploadPdf('/ai/invoices/upload', 'aia-refused.pdf', Buffer.from(`%PDF-1.4\n% refused ${STAMP}\n`));
    await invoices.waitIdle();
    fake.client.beta.messages.stream = saved;
    const r = (await send(browser, 'GET', `/ai/invoices/batch/${up.location.match(/batch\/([a-f0-9]{16})$/)[1]}.json`)).data.files[0];
    assert.equal(r.status, 'failed');
    assert.match(r.error, /declined/);
  });

  await t.test('invoice: with Invoice Extraction switched off, entering by hand still works', async () => {
    const ai = require('../src/ai/aiService');
    await ai.setEnabled('invoice', false, admin.id);
    try {
      const page = await browser.get('/ai/invoices');
      assert.equal(page.status, 200);
      assert.ok(page.text.includes('AI switched off') && page.text.includes('Invoice Extraction is switched off'), 'the page says why');
      const calls = fake.calls.length;
      const up = await uploadPdf('/ai/invoices/upload', 'aia-off.pdf', Buffer.from(`%PDF-1.4\n% off ${STAMP}\n`));
      assert.equal(up.status, 302);
      assert.match(up.location, /\/ai\/invoices$/, 'sent back with a message, nothing queued');
      assert.equal(fake.calls.length, calls, 'Claude not called');
      const m = await browser.post('/ai/invoices/manual', { _csrf: csrf });
      assert.match(m.location, /batch\/[a-f0-9]{16}$/, 'manual entry still opens');
      const mf = (await send(browser, 'GET', `/ai/invoices/batch/${m.location.match(/batch\/([a-f0-9]{16})$/)[1]}.json`)).data.files[0];
      await db.run(`UPDATE ai_doc_extractions SET file_name = 'aia-manual-off' WHERE id = $1`, [mf.id]);
    } finally {
      await ai.setEnabled('invoice', true, admin.id);
    }
  });

  await t.test('Green Recycle from a certificate', async () => {
    const laptop = await db.get('SELECT id, asset_tag FROM assets WHERE serial_number = $1', [SN1]);
    fake.replies.recycle = { document_type: 'recycle_certificate', notes: '', certificates: [{
      recycler: v('AIA Green Recyclers'), certificate_number: v(`AIA-CERT-${STAMP}`, 0.6), recycle_date: v(today()), reference_number: v('', 0),
      items: [{ serial_number: SN1, asset_tag: '', description: 'ThinkPad', confidence: 0.9 }, { serial_number: `AIANOPE${STAMP}`, asset_tag: '', description: 'Unknown', confidence: 0.9 }] }] };
    const up = await uploadPdf('/ai/recycle/upload', 'aia-certificate.pdf', Buffer.from(`%PDF-1.4\n% cert ${STAMP}\n`));
    assert.equal(up.status, 200, up.text.slice(0, 300));
    await invoices.waitIdle();
    const f = (await send(browser, 'GET', `/ai/recycle/batch/${up.data.batch}.json`)).data.files[0];
    assert.equal(f.status, 'ready', f.error || '');
    assert.ok(f.extracted.certificates[0].low.includes('certificate_number'));
    const byCode = Object.fromEntries(f.matches.rows.map(r => [r.code, r]));
    assert.equal(byCode[SN1].asset.id, laptop.id);
    assert.equal(byCode[SN1].problem, null);
    assert.equal(byCode[`AIANOPE${STAMP}`].problem, 'not_found');

    const noVendor = await send(browser, 'POST', '/ai/recycle/apply', { json: { _csrf: csrf, asset_ids: [laptop.id], recycle_date: today(), vendor: '' } });
    assert.equal(noVendor.status, 422);
    const r = await send(browser, 'POST', '/ai/recycle/apply', { json: { _csrf: csrf, asset_ids: [laptop.id], recycle_date: today(), vendor: 'AIA Green Recyclers',
      certificate_no: `AIA-CERT-${STAMP}`, remarks: 'End of life', document_id: f.id } });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.data.recycled, 1);
    const a = await db.get(`SELECT a.status, sl.name AS label, a.custom_fields_data AS cf FROM assets a JOIN status_labels sl ON sl.id = a.status_label_id WHERE a.id = $1`, [laptop.id]);
    assert.equal(a.status, 'archived');
    assert.equal(a.label, 'Retired - Green Recycled');
    assert.equal(a.cf['Recycle Certificate No.'], `AIA-CERT-${STAMP}`);
    assert.equal(a.cf['Recycle Vendor'], 'AIA Green Recyclers');
    assert.ok(a.cf['Recycle Certificate File'], 'certificate file kept on the asset');
    assert.ok(await db.get(`SELECT 1 FROM stock_movements WHERE module_key = 'assets' AND item_id = $1 AND movement_type = 'disposed'`, [laptop.id]));
    assert.ok(await db.get(`SELECT 1 FROM activity_logs WHERE action = 'ASSET_GREEN_RECYCLED' AND description LIKE $1`, [`%${laptop.asset_tag}%`]));
    assert.equal((await db.get('SELECT status FROM ai_doc_extractions WHERE id = $1', [f.id])).status, 'saved');
    const twice = await send(browser, 'POST', '/ai/recycle/apply', { json: { _csrf: csrf, asset_ids: [laptop.id], recycle_date: today(), vendor: 'AIA Green Recyclers' } });
    assert.equal(twice.status, 409, 'already recycled');
    const m = await send(browser, 'POST', '/ai/recycle/match', { json: { _csrf: csrf, codes: `${SN2}\n${SN1}` } });
    assert.deepEqual(m.data.rows.map(x => x.problem), [null, 'recycled']);
    const future = await send(browser, 'POST', '/ai/recycle/apply', { json: { _csrf: csrf, asset_ids: [m.data.rows[0].asset.id], recycle_date: '2099-01-01', vendor: 'x' } });
    assert.equal(future.status, 422);
  });

  await t.test('bulk entry from CSV: preview, then add and update', async () => {
    const csv = [
      'Serial Number,Item Name,Brand,Model,Category,Qty,Purchase Date,Unit Cost,Warranty (months),Vendor,Invoice No,Condition,Notes',
      `${SN2},,,,,,,,,,,Fair,AIA updated by sheet`,
      `,AIA Logitech M100 Mouse,Logitech,M100,,2,2026-05-10,450,12,AIA Test Vendor Pvt Ltd,AIA-INV-CSV-${STAMP},New,`,
      `AIASNBAD${STAMP},AIA Bad Row Laptop,Dell,5440,Laptop,1,31/31/2026,abc,,,,,`
    ].join('\n');
    const fd = new FormData();
    fd.append('_csrf', csrf);
    fd.append('file', new Blob([csv], { type: 'text/csv' }), 'aia-bulk.csv');
    const p = await send(browser, 'POST', '/ai/bulk/preview', { form: fd });
    assert.equal(p.status, 200, p.text.slice(0, 300));
    assert.deepEqual(p.data.rows.map(r => r.action), ['update', 'create', 'error']);
    assert.ok(p.data.rows[0].changes.some(c => c.key === 'condition' && c.to === 'Fair'));
    assert.equal(p.data.rows[1].data.category, 'Accessory', 'category guessed from the item name');
    assert.ok(p.data.rows[2].errors.some(e => /not a date/.test(e)) && p.data.rows[2].errors.some(e => /not a number/.test(e)));

    const fixed = await send(browser, 'POST', '/ai/bulk/check', { json: { _csrf: csrf, rows: [{ n: 4, data: { ...p.data.rows[2].data, purchase_date: '2026-01-31', purchase_cost: '1000' } }] } });
    assert.equal(fixed.data.rows[0].action, 'create', 'an edited row checks clean');

    const r = await send(browser, 'POST', '/ai/bulk/apply', { json: { _csrf: csrf, rows: p.data.rows.slice(0, 2).map(x => ({ n: x.n, data: x.data })) } });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.deepEqual([r.data.created, r.data.updated, r.data.failed], [2, 1, 0]);
    const upd = await db.get('SELECT condition_grade, notes, serial_number FROM assets WHERE serial_number = $1', [SN2]);
    assert.equal(upd.condition_grade, 'Fair');
    assert.equal(upd.notes, 'AIA updated by sheet');
    const mice = await db.query(`SELECT a.*, c.name AS category FROM assets a JOIN asset_categories c ON c.id = a.category_id WHERE a.name = 'AIA Logitech M100 Mouse'`);
    assert.equal(mice.length, 2);
    assert.ok(mice.every(x => x.category === 'Accessory' && x.custom_fields_data['Invoice No.'] === `AIA-INV-CSV-${STAMP}`));
    assert.equal(mice[0].warranty_expiry.toISOString().slice(0, 10), '2027-05-10');
    assert.ok(await db.get(`SELECT 1 FROM activity_logs WHERE action = 'AI_BULK_ENTRY' AND description LIKE '%2 created, 1 updated%'`));
  });

  const label = (await db.get(`SELECT id FROM status_labels WHERE name = 'In Stock'`)).id;
  const laptopCat = (await db.get(`SELECT id FROM asset_categories WHERE name = 'Laptop'`)).id;
  let seq = 0;
  const aged = o => {
    seq += 1;
    const tag = `AIA-AGE-${STAMP}-${seq}`;
    return db.get(`INSERT INTO assets (asset_tag, label_token, name, serial_number, model_number, category_id, status, status_label_id, purchase_date, condition_grade)
      VALUES ($1::text, md5($1::text), 'AIA Aging Laptop', $2, 'T14', $3, 'available', $4, $5, $6) RETURNING *`,
    [tag, `AIASNAGE${STAMP}${seq}`, laptopCat, label, o.bought, o.condition || null]);
  };

  await t.test('aging by condition, oldest first, with actions', async () => {
    const A = await aged({ bought: monthsAgo(108), condition: 'Poor' });
    const B = await aged({ bought: monthsAgo(45), condition: 'Good' });
    const C = await aged({ bought: monthsAgo(6), condition: 'Damaged' });
    const D = await aged({ bought: monthsAgo(18) });
    const E = await aged({ bought: monthsAgo(72), condition: 'Good' });
    aging.invalidate();
    const list = await aging.list({ q: `AIA-AGE-${STAMP}` });
    assert.deepEqual(list.rows.map(r => r.id), [A.id, E.id, B.id, D.id, C.id], 'oldest purchase first');
    const by = Object.fromEntries(list.rows.map(r => [r.id, r]));
    assert.equal(by[A.id].suggestion, 'recycle');
    assert.equal(by[E.id].suggestion, 'recycle', '25% past its life');
    assert.equal(by[B.id].suggestion, 'replace_soon');
    assert.equal(by[C.id].suggestion, 'needs_repair');
    assert.equal(by[D.id].suggestion, 'active');
    assert.equal(by[D.id].cond, 'Good');
    assert.equal(by[D.id].inferred, true, 'no condition recorded: inferred');
    assert.ok(by[A.id].remaining_m < 0 && /past its life/.test(by[A.id].reason));
    assert.ok(by[C.id].remaining_m < by[C.id].life_m - by[C.id].age_m, 'Damaged ages faster');
    assert.deepEqual(await aging.ids({ suggestion: 'recycle' }).then(ids => ids.filter(id => [A.id, E.id].includes(id))), [A.id, E.id]);

    const pageRes = await browser.get(`/ai/aging?q=AIA-AGE-${STAMP}`);
    assert.equal(pageRes.status, 200);
    assert.ok(pageRes.text.indexOf(A.asset_tag) < pageRes.text.indexOf(C.asset_tag));

    const set = await browser.post('/ai/aging/condition', { _csrf: csrf, ids: `${B.id},${D.id}`, condition: 'Poor', back: '//evil.example/x' });
    assert.equal(set.status, 302);
    assert.match(set.location, /\/ai\/aging$/, 'never redirects off the page');
    assert.deepEqual((await db.query('SELECT condition_grade FROM assets WHERE id = ANY($1::int[]) ORDER BY id', [[B.id, D.id]])).map(r => r.condition_grade), ['Poor', 'Poor']);
    assert.ok(await db.get(`SELECT 1 FROM activity_logs WHERE action = 'ASSET_CONDITION_GRADE' AND description LIKE $1`, [`%${B.asset_tag}%`]));
    aging.invalidate();
    assert.equal((await aging.list({ q: B.asset_tag })).rows[0].suggestion, 'recycle', 'Poor and past its life now');

    const go = await browser.post('/ai/aging/recycle', { _csrf: csrf, ids: `${A.id},${E.id}` });
    assert.match(go.location, /\/ai\/bulk\?tab=recycle&from=aging$/);
    const bulk = await browser.get('/ai/bulk?tab=recycle&from=aging');
    assert.equal(bulk.status, 200);
    assert.ok(bulk.text.includes(A.asset_tag) && bulk.text.includes(E.asset_tag), 'the recycle form is filled in');

    const life = await browser.post('/ai/aging/life', { _csrf: csrf, life_Laptop: '120' });
    assert.equal(life.status, 302);
    aging.invalidate();
    assert.equal((await aging.list({ q: E.asset_tag })).rows[0].suggestion, 'active', 'longer expected life');
  });

  await t.test('issue dropdown with Others on Faulty & Repairs', async () => {
    const list = await issues.active();
    for (const name of ['Not Powering On', 'Screen Damage', 'Battery Issue', 'Slow Performance', 'Physical Damage']) assert.ok(list.some(i => i.name === name), name);
    const battery = list.find(i => i.name === 'Battery Issue');
    const P = await aged({ bought: monthsAgo(20), condition: 'Good' });
    const Q = await aged({ bought: monthsAgo(20), condition: 'Good' });
    const assetPage = await browser.get(`/repairs/assets/${P.id}`);
    assert.equal(assetPage.status, 200);
    assert.ok(assetPage.text.includes('Battery Issue') && assetPage.text.includes('__other'));

    const r1 = await browser.post(`/repairs/assets/${P.id}/status`, { _csrf: csrf, status: 'faulty', issue_type: String(battery.id), remarks: '' });
    assert.equal(r1.status, 302);
    const ev = await db.get('SELECT issue_type, fault_category FROM asset_condition_events WHERE asset_id = $1 ORDER BY id DESC LIMIT 1', [P.id]);
    assert.deepEqual(ev, { issue_type: 'Battery Issue', fault_category: 'battery' });

    const r2 = await browser.post(`/repairs/assets/${Q.id}/status`, { _csrf: csrf, status: 'faulty', issue_type: '__other', issue_other: 'AIA Fan makes grinding noise' });
    assert.equal(r2.status, 302);
    const pending = await db.get(`SELECT * FROM issue_types WHERE name = 'AIA Fan makes grinding noise'`);
    assert.equal(pending.status, 'pending');
    assert.equal((await db.get('SELECT issue_type FROM asset_condition_events WHERE asset_id = $1 ORDER BY id DESC LIMIT 1', [Q.id])).issue_type, 'AIA Fan makes grinding noise');

    const review = await browser.get('/ai/issues');
    assert.equal(review.status, 200);
    assert.ok(review.text.includes('AIA Fan makes grinding noise'));
    await browser.post(`/ai/issues/${pending.id}/approve`, { _csrf: csrf, name: 'AIA Fan Noise', fault_category: 'other' });
    assert.ok((await issues.active()).some(i => i.name === 'AIA Fan Noise'), 'added to the dropdown');
    await browser.post('/ai/issues/add', { _csrf: csrf, name: 'AIA Hinge Broken', fault_category: 'screen' });
    const hinge = (await issues.active()).find(i => i.name === 'AIA Hinge Broken');
    assert.equal(hinge.fault_category, 'screen');
    await browser.post(`/ai/issues/${hinge.id}/remove`, { _csrf: csrf });
    assert.ok(!(await issues.active()).some(i => i.name === 'AIA Hinge Broken'));
    assert.ok(await db.get(`SELECT 1 FROM activity_logs WHERE action = 'ISSUE_TYPE_SUGGESTED' AND description LIKE '%AIA Fan makes grinding noise%'`));
  });

  await t.test('dashboard, briefing, alerts and Claude settings', async () => {
    aging.invalidate();
    const page = await browser.get('/ai/overview');
    assert.equal(page.status, 200);
    for (const s of ['By status', 'By condition', 'By age', 'Green recycled', 'Warranty alerts', 'briefingCard(']) assert.ok(page.text.includes(s), s);

    fake.replies.text = '- 2 laptops are past their life: recycle them.\n- No warranties end this month.';
    const brief = await send(browser, 'POST', '/ai/overview/briefing', { json: { _csrf: csrf, refresh: true } });
    assert.equal(brief.status, 200, brief.text.slice(0, 300));
    assert.match(brief.data.text, /recycle them/);
    assert.match(JSON.stringify(fake.calls.at(-1).messages), /active_assets/, 'Claude gets the numbers, not raw records');
    assert.ok((await browser.get('/ai/overview')).text.includes('recycle them'), 'cached for the day');

    const sent = await overview.runAlerts({ force: true });
    assert.ok(!sent.skipped);
    const note = await db.get(`SELECT subject, message FROM notifications WHERE user_id = $1 AND type = 'ai_lifecycle_alert' ORDER BY id DESC LIMIT 1`, [admin.id]);
    assert.ok(note && /end of life|past their life/.test(note.message));
    assert.equal((await overview.runAlerts()).skipped, 'already sent today');

    const settingsPage = await browser.get('/settings/ai');
    assert.equal(settingsPage.status, 200);
    assert.ok(settingsPage.text.includes('API connection') && settingsPage.text.includes('The key is never stored'), 'Phase 5 renamed the Claude card to API connection');
    const ping = await send(browser, 'POST', '/settings/ai/claude/test', { json: { _csrf: csrf } });
    fake.replies.text = 'OK';
    const ping2 = await send(browser, 'POST', '/settings/ai/claude/test', { json: { _csrf: csrf } });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping2.data, { ok: true, model: 'claude-opus-5-5' });
    await browser.post('/settings/ai/claude', { _csrf: csrf, claude_model: 'claude-haiku-5-5', claude_effort: 'medium' });
    await send(browser, 'POST', '/settings/ai/claude/test', { json: { _csrf: csrf } });
    assert.equal(fake.calls.at(-1).model, 'claude-haiku-5-5');
    assert.ok(!('betas' in fake.calls.at(-1)), 'no fallback header for a model without it');
    await browser.post('/settings/ai/claude', { _csrf: csrf, claude_model: 'nonsense', claude_effort: 'max' });
    assert.deepEqual(await claude.config(), { model: 'claude-opus-5-5', effort: 'max' });
  });

  await t.test('simplified menu, permissions and Claude switched off', async () => {
    const home = (await browser.get('/ai/overview')).text;
    for (const href of ['/ai/invoices', '/ai/bulk', '/ai/aging', '/new-joinees', '/planning', '/repairs', '/settings/ai']) assert.ok(home.includes(`href="${href}"`), href);
    assert.ok(home.includes('More modules'));
    for (const hidden of ['/inventory/licenses', '/procurement', '/users', '/reports']) assert.ok(home.includes(`href="${hidden}"`), `${hidden} kept under More modules`);
    assert.equal((await browser.get('/')).status, 200, 'the classic dashboard still works');

    const staff = new env.Browser(app.base);
    const landing = await staff.login('aia-employee@hams.test', PASSWORD);
    assert.ok(!/\/ai\/overview$/.test(landing.location), 'employees keep their own home page');
    assert.notEqual((await staff.get('/ai/invoices')).status, 200);
    assert.notEqual((await staff.get('/ai/aging')).status, 200);
    assert.notEqual((await staff.get('/ai/issues')).status, 200);

    claude._setClient(null);
    const keep = { k: process.env.ANTHROPIC_API_KEY, t: process.env.ANTHROPIC_AUTH_TOKEN };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    try {
      assert.equal(claude.configured(), false);
      const off = await browser.get('/ai/invoices');
      assert.ok(off.text.includes('Claude not set up') && off.text.includes('ANTHROPIC_API_KEY'));
      const up = await uploadPdf('/ai/invoices/upload', 'aia-nokey.pdf');
      assert.equal(up.status, 302);
      assert.match(up.location, /\/ai\/invoices$/, 'sent back with a message, nothing queued');
      assert.equal((await db.get(`SELECT COUNT(*)::int AS n FROM ai_doc_extractions WHERE file_name = 'aia-nokey.pdf'`)).n, 0);
      assert.equal((await browser.get('/ai/overview')).status, 200, 'the dashboard works without Claude');
    } finally {
      if (keep.k !== undefined) process.env.ANTHROPIC_API_KEY = keep.k;
      if (keep.t !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = keep.t;
      claude._setClient(fake.client);
    }
  });
});
