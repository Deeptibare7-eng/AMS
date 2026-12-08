// AI Phase 5: the revamped Settings > AI. Offline: the extraction confidence threshold and the
// usage-days whitelist. Then on the test database, through the real app and a fake Claude (no key
// is used, nothing is billed): the API connection card never shows the key; each feature switch
// turns its AI off (the screen falls back to manual) and back on; thresholds are validated, saved,
// audited and read by the features; the usage log per feature with its last error (key redacted);
// the empty in-house sections are hidden and come back when switched on; admins only.
// Needs a test database: node tools/setup-test-db.js (skipped without one).
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const { after } = test;

after(async () => { await require('../src/core/db').pool.end().catch(() => {}); });

const documents = require('../src/ai/automation/documents');
const panel = require('../src/ai/settingsPanel');
const PASSWORD = 'PhaseFive-Test-Pass-2026!';
const EMAIL = n => `p5q-${n}@hams.test`;
const FAKE_KEY = 'sk-ant-api03-P5QFAKEKEYNEVERSHOWN0000';
const KEYS = ['feature_invoice', 'feature_repair', 'idle_days', 'warranty_alert_days', 'extract_confidence_pct', 'repair_replace_pct'];

// ---------------- offline ----------------
test('the extraction confidence threshold decides which values are highlighted', () => {
  const raw = { invoices: [{ vendor: 'P5Q Vendor', invoice_number: 'P5Q-1', invoice_date: '2026-11-01', po_number: '', order_number: '', currency: 'INR',
    subtotal: null, tax_total: null, grand_total: null, confidence: 0.8, unsure: [], laptops: [], other_lines: [] }] };
  assert.deepEqual(documents.cleanInvoices(raw).invoices[0].low, [], 'default 75 %: 0.8 is sure enough');
  assert.deepEqual(documents.cleanInvoices(raw, 0.85).invoices[0].low.sort(), ['currency', 'invoice_date', 'invoice_number', 'vendor']);
  const cert = { certificates: [{ recycler: { value: 'P5Q Recycler', confidence: 0.8 }, certificate_number: { value: 'C-1', confidence: 0.95 },
    recycle_date: { value: '2026-11-01', confidence: 0.95 }, reference_number: { value: '', confidence: 0 }, items: [] }] };
  assert.deepEqual(documents.cleanCertificates(cert).certificates[0].low, []);
  assert.deepEqual(documents.cleanCertificates(cert, 0.9).certificates[0].low, ['recycler']);
  assert.deepEqual([documents.LOW, documents.LOW_PCT], [0.75, { min: 50, max: 99 }]);
});

test('usage days: only 7, 30 or 90', () => {
  assert.deepEqual(['7', 30, '90', 'abc', '365', undefined, '7; DROP TABLE x'].map(panel.usageDays), [7, 30, 90, 30, 30, 30, 30]);
  assert.deepEqual(panel.THRESHOLDS.map(t => [t.key, t.min, t.max, t.def]), [
    ['idle_days', 1, 3650, 30], ['warranty_alert_days', 1, 365, 30], ['extract_confidence_pct', 50, 99, 75], ['repair_replace_pct', 10, 100, 50]]);
});

// ---------------- on the test database ----------------
function fakeClaude() {
  const calls = [];
  const state = { reply: {}, text: null };
  const respond = async body => {
    calls.push(body);
    const text = state.text !== null ? state.text : JSON.stringify(state.reply);
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 300, output_tokens: 40 } };
  };
  const stream = body => ({ finalMessage: () => respond(body) });
  return { calls, state, client: { messages: { stream }, beta: { messages: { stream } } } };
}

const laptop = { description: 'P5Q Book 14', brand: 'Dell', model_name: 'P5Q Book 14', model_number: '', quantity: 1, unit_price: 60000, tax: 10800, line_total: 70800,
  warranty_months: 36, warranty_text: '3 Years', processor: 'Intel Core i5', cores: 10, ram_gb: 16, storage: '512 GB SSD', os: 'Windows 11 Pro',
  service_tags: ['P5QTAG1'], confidence: 0.85, unsure: [] };
const INVOICE = { document_type: 'invoice', notes: '', invoices: [{ vendor: 'P5Q Vendor', invoice_number: 'P5Q-INV-1', invoice_date: '2026-11-01', po_number: '', order_number: '',
  currency: 'INR', subtotal: 60000, tax_total: 10800, grand_total: 70800, confidence: 0.85, unsure: [], laptops: [laptop], other_lines: [] }] };

async function cleanup(db, settings, before) {
  const users = `SELECT id FROM users WHERE email LIKE 'p5q-%@hams.test'`;
  await db.run(`DELETE FROM ai_usage_log WHERE user_id IN (${users}) OR error_message LIKE 'P5Q%'`).catch(() => {});
  for (const k of KEYS) {
    if (before && before[k] !== undefined) await db.run(`UPDATE settings SET setting_value = $2 WHERE group_key = 'ai' AND setting_key = $1`, [k, before[k]]);
    else await db.run(`DELETE FROM settings WHERE group_key = 'ai' AND setting_key = $1`, [k]);
  }
  await db.run(`DELETE FROM user_roles WHERE user_id IN (${users})`);
  await db.run(`DELETE FROM users WHERE email LIKE 'p5q-%@hams.test'`).catch(() => {});   // activity log lines stay (append-only)
  await settings.loadSettings();
}

test('Phase 5 on the test database', { concurrency: false, timeout: 180000 }, async t => {
  const why = await env.unavailable();
  if (why) return t.skip(why);
  const db = require('../src/core/db');
  const settings = require('../src/services/settingsService');
  const claude = require('../src/ai/llm/claude');
  const aiService = require('../src/ai/aiService');
  const flags = require('../src/ai/flags');
  const joinees = require('../src/ai/automation/joinees');
  const forecast = require('../src/ai/automation/forecast');
  const jobs = require('../src/services/repairs/jobs');

  const before = Object.fromEntries((await db.query(`SELECT setting_key, setting_value FROM settings WHERE group_key = 'ai' AND setting_key = ANY($1)`, [KEYS])).map(r => [r.setting_key, r.setting_value]));
  await cleanup(db, settings, null);
  const fake = fakeClaude();
  claude._setClient(fake.client);
  const savedKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = FAKE_KEY;   // only to prove the page never shows it: the fake client answers

  const users = {
    admin: await env.ensureUser({ email: EMAIL('admin'), name: 'P5Q admin', role: 'super_admin', password: PASSWORD }),
    employee: await env.ensureUser({ email: EMAIL('employee'), name: 'P5Q employee', role: 'employee', password: PASSWORD })
  };
  const app = await env.startApp();
  t.after(async () => {
    claude._setClient(null);
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey;
    await app.close();
    await cleanup(db, settings, before);
  });
  const login = async u => { const b = new env.Browser(app.base); await b.login(u.email, PASSWORD); return b; };
  const [admin, employee] = await Promise.all([login(users.admin), login(users.employee)]);
  const csrf = b => b.csrf('/profile');
  const audited = action => db.get(`SELECT description FROM activity_logs WHERE user_id = $1 AND action = $2 ORDER BY id DESC LIMIT 1`, [users.admin.id, action]);
  const page = async (url = '/settings/ai') => { const r = await admin.get(url); assert.equal(r.status, 200, r.text.slice(0, 300)); return r.text; };

  await t.test('API connection: provider, model, a masked key status and Test connection; the key never reaches the page', async () => {
    const html = await page();
    for (const s of ['API connection', 'Anthropic (Claude)', 'Test connection', 'from ANTHROPIC_API_KEY in .env', 'The key is never stored', 'claude_model', 'claude_effort']) assert.ok(html.includes(s), s);
    assert.ok(!html.includes('P5QFAKEKEY') && !html.includes(FAKE_KEY), 'the key itself is not in the page');
    fake.state.text = 'OK';
    const ping = await fetch(app.base + '/settings/ai/claude/test', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json',
      cookie: [...admin.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ _csrf: await csrf(admin) }) });
    const body = await ping.json();
    assert.equal(ping.status, 200);
    assert.equal(body.ok, true);
    assert.ok(!JSON.stringify(body).includes('P5QFAKEKEY'));
    fake.state.text = null;
    assert.ok((await db.get(`SELECT id FROM ai_usage_log WHERE feature = 'settings' AND ok AND user_id = $1`, [users.admin.id])), 'the test is in the usage log');
  });

  await t.test('feature switches: off means no AI call and a manual screen; on again works', async () => {
    let html = await page();
    for (const f of Object.values(aiService.FEATURES)) assert.ok(html.includes(f.label), f.label);
    let r = await admin.post('/settings/ai/features', { _csrf: await csrf(admin), feature: 'invoice', on: '0' });
    assert.equal(r.status, 302);
    assert.match(r.location, /\/settings\/ai#ai-features$/);
    assert.equal(await settings.get('ai', 'feature_invoice'), '0');
    assert.match((await audited('AI_FEATURE_SWITCHED')).description, /"Invoice Extraction" switched off/);
    const st = await aiService.status('invoice');
    assert.deepEqual([st.enabled, st.ready], [false, false]);
    const calls = fake.calls.length;
    fake.state.reply = INVOICE;
    await assert.rejects(documents.read({ name: 'p5q.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') }, 'invoice', { userId: users.admin.id }),
      e => e.code === 'off' && /switched off in Settings > AI/.test(e.message));
    assert.equal(fake.calls.length, calls, 'switched off: Claude is not asked');
    const upload = await admin.get('/ai/invoices');
    assert.equal(upload.status, 200, 'the upload page still works');
    assert.match(upload.text, /You can still enter an invoice by hand/);
    html = await page();
    assert.match(html, /Invoice Extraction<\/span>\s*<span[^>]*>Off · manual only/);

    r = await admin.post('/settings/ai/features', { _csrf: await csrf(admin), feature: 'invoice', on: '1' });
    assert.equal(r.status, 302);
    assert.equal((await aiService.status('invoice')).ready, true);
    const read = await documents.read({ name: 'p5q.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') }, 'invoice', { userId: users.admin.id });
    assert.equal(read.extracted.invoices[0].invoice_number.value, 'P5Q-INV-1');
    assert.equal(fake.calls.length, calls + 1);

    // An unknown feature changes nothing and says so.
    r = await admin.post('/settings/ai/features', { _csrf: await csrf(admin), feature: 'everything', on: '0' });
    assert.equal(r.status, 302);
    assert.match(await page(), /Unknown AI feature/);
  });

  await t.test('thresholds: checked, all-or-nothing, audited, and read by the features', async () => {
    const form = async values => admin.post('/settings/ai/thresholds', { _csrf: await csrf(admin), ...values });
    let r = await form({ idle_days: '0', warranty_alert_days: '30', extract_confidence_pct: '75', repair_replace_pct: 'lots' });
    assert.equal(r.status, 302);
    assert.match(r.location, /#ai-thresholds$/);
    let html = await page();
    assert.match(html, /Nothing saved\. Idle inventory: must be from 1 to 3650 days\. Max repair cost before replace: enter a whole number from 10 to 100\./);
    assert.deepEqual([await joinees.idleDays(), await jobs.replacePct()], [30, 50], 'nothing saved');
    for (const bad of [{ extract_confidence_pct: '100' }, { extract_confidence_pct: '49' }, { warranty_alert_days: '366' }, { idle_days: '12.5' }, { idle_days: '-3' }]) {
      await form({ idle_days: '30', warranty_alert_days: '30', extract_confidence_pct: '75', repair_replace_pct: '50', ...bad });
      assert.deepEqual([await joinees.idleDays(), await forecast.warrantyDays(), await documents.lowThreshold(), await jobs.replacePct()], [30, 30, 0.75, 50], JSON.stringify(bad));
    }
    r = await form({ idle_days: '45', warranty_alert_days: '60', extract_confidence_pct: '90', repair_replace_pct: '40' });
    assert.equal(r.status, 302);
    assert.deepEqual([await joinees.idleDays(), await forecast.warrantyDays(), await documents.lowThreshold(), await jobs.replacePct()], [45, 60, 0.9, 40]);
    assert.match((await audited('AI_THRESHOLDS_CHANGED')).description, /Idle inventory 30 → 45 days; Warranty alert 30 → 60 days; Extraction confidence threshold 75 → 90 %; Max repair cost before replace 50 → 40 % of value/);
    html = await page();
    assert.ok(html.includes('value="45"') && html.includes('value="90"'), 'the form shows the values in use');
    // A document read now is checked against 90 %: the 0.85 values are highlighted.
    fake.state.reply = INVOICE;
    const read = await documents.read({ name: 'p5q.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') }, 'invoice', { userId: users.admin.id });
    assert.ok(read.extracted.invoices[0].low.includes('vendor') && read.extracted.invoices[0].low.includes('laptops.0.model_name'), read.extracted.invoices[0].low.join());
    r = await form({ idle_days: '45', warranty_alert_days: '60', extract_confidence_pct: '90', repair_replace_pct: '40' });
    assert.match(await page(), /No threshold changed/);
  });

  await t.test('usage log: calls per feature, worked/failed, tokens, cost and the last error (key redacted)', async () => {
    await aiService.record('repair', { ok: true, model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 200 }, ms: 900, userId: users.admin.id });
    await aiService.record('repair', { ok: false, model: 'claude-opus-5-5', code: 'timeout', message: `P5Q took too long with key ${FAKE_KEY}`, ms: 60000, userId: users.admin.id });
    const u = await panel.usage(7);
    const repair = u.rows.find(x => x.feature === 'repair');
    assert.ok(repair.calls >= 2 && repair.ok >= 1 && repair.failed >= 1);
    assert.ok(repair.input_tokens >= 1000 && repair.cost_usd > 0);
    assert.equal(repair.label, 'Repair AI');
    assert.equal(repair.last_error.error_code, 'timeout');
    assert.match(repair.last_error.error_message, /^P5Q took too long with key \[redacted\]$/);
    assert.ok(u.rows.some(x => x.feature === 'invoice' && x.ok >= 2) && u.rows.some(x => x.feature === 'settings' && x.label === 'Connection test'));
    assert.ok(u.totals.calls >= 5);
    const html = await page('/settings/ai?usage_days=7');
    assert.ok(html.includes('Usage log') && html.includes('Repair AI') && html.includes('P5Q took too long with key [redacted]') && html.includes('Last error:'));
    assert.ok(!html.includes('P5QFAKEKEY'), 'the key is redacted in the log and on the page');
    assert.match(html, /usage_days=7#ai-usage"[^>]*border-blue-500/);
    assert.equal((await admin.get('/settings/ai?usage_days=1%27%20OR%201=1')).status, 200, 'an odd value falls back to 30 days');
  });

  await t.test('in-house sections: under Advanced; empty ones hidden until switched on', async () => {
    const admins = await db.get(`SELECT * FROM users WHERE id = $1`, [users.admin.id]);
    let html = await page();
    assert.ok(html.includes('Advanced (in-house models)') && html.includes('AI master switch') && html.includes('Capabilities') && html.includes('AI jobs'));
    assert.ok(html.indexOf('Usage log') < html.indexOf('Advanced (in-house models)'), 'the new cards come first');
    const snapsWas = (await flags.overview()).find(c => c.key === 'snapshots').switch;
    const rows = Number((await require('../src/ai/features/snapshots').stats()).rows);
    await flags.setFlag('snapshots', false, admins);
    html = await page();
    if (!rows) assert.ok(!html.includes('History recorded so far'), 'hidden while snapshots are off and empty');
    await flags.setFlag('snapshots', true, admins);
    assert.ok((await page()).includes('History recorded so far'), 'back once switched on');
    await flags.setFlag('snapshots', snapsWas, admins);
    const trained = (await db.get(`SELECT COUNT(*)::int AS n FROM ai_models`)).n;
    const drift = await require('../src/ai/governance/driftCheck').latest().catch(() => []);
    const fb = await require('../src/ai/governance/feedback').summary();
    html = await page();
    assert.equal(html.includes('id="models"'), trained > 0, 'Models only once something is trained');
    assert.equal(html.includes('id="drift"'), drift.length > 0, 'Drift only once a check ran');
    assert.equal(html.includes('id="feedback"'), Number(fb.total) > 0, 'Feedback only once there is some');
    assert.equal(html.includes('>Agents</h2>'), (await flags.overview()).some(c => c.key === 'agents' && c.switch), 'Agents only while switched on');
  });

  await t.test('admins only', async () => {
    assert.equal((await employee.get('/settings/ai')).status, 403);
    const tok = await csrf(employee);
    assert.equal((await employee.post('/settings/ai/features', { _csrf: tok, feature: 'repair', on: '0' })).status, 403);
    assert.equal(await aiService.enabled('repair'), true, 'not switched');
    assert.equal((await employee.post('/settings/ai/thresholds', { _csrf: tok, idle_days: '1', warranty_alert_days: '1', extract_confidence_pct: '50', repair_replace_pct: '10' })).status, 403);
    assert.equal(await joinees.idleDays(), 45, 'not changed');
    assert.equal((await employee.post('/settings/ai/claude', { _csrf: tok, claude_model: 'claude-haiku-5-5', claude_effort: 'low' })).status, 403);
    const anon = new env.Browser(app.base);
    const r = await anon.get('/settings/ai');
    assert.equal(r.status, 302);
    assert.match(r.location, /login/);
    assert.equal((await anon.post('/settings/ai/features', { feature: 'repair', on: '0' })).status !== 200, true);
    assert.equal(await aiService.enabled('repair'), true);
  });
});
