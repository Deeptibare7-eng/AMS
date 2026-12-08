// AI Phase 3: repair jobs (services/repairs/jobs, routes/repairJobs). The fault categories and the
// keyword rules offline; then on the test database, through the real app and a fake Claude: who may
// open the screens, the category suggestion (AI, AI off, AI wrong, nothing saved), opening a job on
// a stock asset and on a checked-out one (condition, stock label, check-in), the stage workflow
// (vendor needed, versions, allowed steps, overdue, repaired, back to stock, returned to user,
// scrapped), the guard on direct condition changes, the checks (warranty, repeat failures on the
// asset and the model, repair or replace and its setting), the dashboard and the asset pages.
// Needs a test database: node tools/setup-test-db.js (skipped without one).
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const { after } = test;

after(async () => { await require('../src/core/db').pool.end().catch(() => {}); });

const jobs = require('../src/services/repairs/jobs');
const PASSWORD = 'RepairJobs-Test-Pass-2026!';
const EMAIL = n => `rpj-${n}@hams.test`;
const day = n => { const d = new Date(Date.now() + n * 864e5); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

test('the 16 fault categories, the stages and the keyword rules', async () => {
  assert.equal(Object.keys(jobs.CATEGORIES).length, 16);
  assert.deepEqual(jobs.SUGGEST_SCHEMA.properties.category.enum, Object.keys(jobs.CATEGORIES), 'the AI can only answer one of them');
  assert.equal(jobs.CATEGORIES.other, 'Other');
  assert.deepEqual(['display', 'touchpad', 'charging', 'os_software', 'ram', 'liquid_damage'].map(jobs.coarse), ['screen', 'keyboard', 'battery', 'software', 'other', 'other']);
  assert.deepEqual(jobs.OPEN, ['received', 'diagnosing', 'sent_to_vendor', 'awaiting_parts', 'repaired']);
  for (const [s, S] of Object.entries(jobs.STAGES)) {
    assert.ok(Array.isArray(jobs.FLOW[s]), s);
    assert.equal(jobs.FLOW[s].length === 0, !!S.closed, `${s}: only closed stages end the flow`);
    for (const n of jobs.FLOW[s]) assert.ok(jobs.STAGES[n], `${s} -> ${n}`);
  }
  assert.ok(jobs.FLOW.repaired.includes('returned_to_user') && jobs.FLOW.repaired.includes('back_to_stock'));
  const cat = async t => (await jobs.ruleCategory(t)).category;
  assert.equal(await cat('Spilled coffee on the keyboard'), 'liquid_damage', 'liquid wins over keyboard');
  assert.equal(await cat('Screen flickers with lines'), 'display');
  assert.equal(await cat('Battery drains in an hour'), 'battery');
  assert.equal(await cat('Charger port is loose'), 'charging');
  assert.equal(await cat('Blue screen on every boot'), 'os_software');
  assert.equal(await cat('Touchpad cursor jumps'), 'touchpad');
  assert.equal(await cat('Fan is very loud and it gets very hot'), 'overheating');
  assert.equal(await cat('Hinge cracked after it fell'), 'physical_damage');
  const r = await jobs.ruleCategory('Wi-Fi keeps dropping');
  assert.deepEqual([r.category, r.confidence], ['network', 0.6]);
  assert.match(r.reason, /mention "Wi-Fi"/);
});

// A fake Claude for the category suggestion: answers state.reply (or throws state.error).
function fakeClaude() {
  const calls = [];
  const state = { error: null, reply: { category: 'display', confidence: 1.7, reason: '  "flickers" points to the screen.  ' } };
  const respond = async body => {
    calls.push(body);
    if (state.error) throw state.error;
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(state.reply) }], usage: { input_tokens: 120, output_tokens: 30 } };
  };
  const stream = body => ({ finalMessage: () => respond(body) });
  return { calls, state, client: { messages: { stream }, beta: { messages: { stream } } } };
}

// Everything is named RPJ… / rpj-…@hams.test. Activity log lines stay (append-only).
async function cleanup(db, settings) {
  const assets = `SELECT id FROM assets WHERE asset_tag LIKE 'RPJ-%'`;
  const users = `SELECT id FROM users WHERE email LIKE 'rpj-%@hams.test'`;
  await db.run(`DELETE FROM ai_usage_log WHERE user_id IN (${users})`).catch(() => {});
  await db.run(`DELETE FROM settings WHERE group_key = 'ai' AND setting_key IN ('feature_repair', 'repair_replace_pct')`);
  await db.run(`DELETE FROM notifications WHERE type = ANY($1::text[]) OR user_id IN (${users})`, [['repair_faulty', 'repair_risk']]);
  await db.run(`DELETE FROM email_log WHERE type = ANY($1::text[])`, [['repair_faulty', 'repair_risk']]).catch(() => {});
  await db.run(`DELETE FROM stock_movements WHERE module_key = 'assets' AND item_id IN (${assets})`);
  await db.run(`DELETE FROM assignments WHERE asset_id IN (${assets})`);
  await db.run(`DELETE FROM assets WHERE asset_tag LIKE 'RPJ-%'`);   // their repair jobs, steps and conditions go with them
  await db.run(`DELETE FROM user_roles WHERE user_id IN (${users})`);
  await db.run(`DELETE FROM users WHERE email LIKE 'rpj-%@hams.test'`);
  await settings.loadSettings();
}

let seq = 0;
// A free laptop in Powai stock. o: model, warranty (YYYY-MM-DD).
async function laptop(db, o = {}) {
  seq += 1;
  const cat = (await db.get(`SELECT id FROM asset_categories WHERE name = 'Laptop'`)).id;
  const label = (await db.get(`SELECT id FROM status_labels WHERE name = 'In Stock'`)).id;
  const tag = `RPJ-${String(Date.now()).slice(-6)}-${seq}`;
  return db.get(`INSERT INTO assets (asset_tag, label_token, name, serial_number, model_number, category_id, status, status_label_id,
      purchase_date, warranty_expiry, purchase_cost, custom_fields_data)
    VALUES ($1::text, md5($1::text), $2, $3, $2, $4, 'available', $5, $6, $7, 85000, $8) RETURNING *`,
  [tag, o.model || 'RPJ Latitude 5440', `SNRPJ${seq}${String(Date.now()).slice(-5)}`, cat, label, day(-365), o.warranty || day(2 * 365),
    JSON.stringify({ 'Machine Name': 'L&T IT Stock 01/10/26', Processor: 'Intel Core i7-1265U', 'RAM Size (GB)': '16' })]);
}

test('Repair jobs on the test database', { concurrency: false }, async t => {
  const why = await env.unavailable();
  if (why) return t.skip(why);
  const db = require('../src/core/db');
  const settings = require('../src/services/settingsService');
  const svc = require('../src/services/repairs');
  const { ALL } = require('../src/services/repairs/scope');
  const claude = require('../src/ai/llm/claude');
  const fake = fakeClaude();
  claude._setClient(fake.client);
  await cleanup(db, settings);
  await db.run(`UPDATE modules SET is_active = TRUE WHERE name = 'repairs'`);
  require('../src/services/moduleService').clearCache();
  require('../src/services/repairs/repo').installed.reset();
  jobs.installed.reset();
  assert.ok(await jobs.installed(), 'database/repair_jobs.sql is applied to the test database');

  const users = {
    admin: await env.ensureUser({ email: EMAIL('admin'), name: 'RPJ admin', role: 'super_admin', password: PASSWORD }),
    employee: await env.ensureUser({ email: EMAIL('employee'), name: 'RPJ employee', role: 'employee', password: PASSWORD }),
    holder: await env.ensureUser({ email: EMAIL('holder'), name: 'RPJ holder', role: 'employee', password: PASSWORD })
  };
  const A1 = await laptop(db);                                  // in stock, in warranty
  const A2 = await laptop(db);                                  // checked out to the holder
  const A3 = await laptop(db, { warranty: day(-30) });          // to be scrapped
  const OLD = await laptop(db, { warranty: day(-10) });         // out of warranty: repair or replace
  const FLEET = [];
  for (let i = 0; i < 4; i++) FLEET.push(await laptop(db, { model: 'RPJ Fleet 9' }));
  const app = await env.startApp();
  t.after(async () => { claude._setClient(null); await app.close(); await cleanup(db, settings); });
  const login = async u => { const b = new env.Browser(app.base); await b.login(u.email, PASSWORD); return b; };
  const [admin, employee] = await Promise.all([login(users.admin), login(users.employee)]);
  const post = async (b, url, form = {}) => b.post(url, { _csrf: await b.csrf('/profile'), ...form });
  const everyone = { view: ALL, act: ALL };
  const rejects = (p, status, re) => assert.rejects(p, e => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });
  const asset = id => db.get('SELECT a.status, a.assigned_to, sl.name AS label FROM assets a LEFT JOIN status_labels sl ON sl.id = a.status_label_id WHERE a.id = $1', [id]);
  const cond = id => db.get('SELECT status, fault_category, repairs FROM asset_conditions WHERE asset_id = $1', [id]);
  const jobOf = id => db.get('SELECT * FROM asset_repairs WHERE asset_id = $1 ORDER BY id DESC LIMIT 1', [id]);
  const loaded = async id => (await svc.loadAssets('a.id = $1', [id]))[0];
  let job1;

  await t.test('who may open the screens: the Asset Management Team, not employees', async () => {
    assert.equal((await employee.get('/repairs/jobs')).status, 403);
    assert.equal((await employee.get(`/repairs/jobs/new/${A1.id}`)).status, 403);
    assert.equal((await post(employee, `/repairs/jobs/new/${A1.id}`, { fault_category: 'display' })).status, 403);
    const list = await admin.get('/repairs/jobs');
    assert.equal(list.status, 200);
    assert.match(list.text, /Repair cost per month/);
    assert.match(list.text, /Most common faults by model/);
    assert.match((await admin.get('/repairs')).text, /href="[^"]*\/repairs\/jobs"/, 'linked from Faulty & Repairs');
    const form = await admin.get(`/repairs/jobs/new/${A1.id}`);
    assert.equal(form.status, 200);
    assert.match(form.text, /Report Fault \/ Receive for Repair/);
    assert.match(form.text, /Still under warranty until/);
    assert.match(form.text, /Charging Port\/Adapter/);
    assert.equal((form.text.match(/<option value="[a-z_]+">/g) || []).filter(o => Object.keys(jobs.CATEGORIES).some(k => o === `<option value="${k}">`)).length, 16, 'all 16 categories offered');
    assert.match((await admin.get(`/assets/${A1.id}`)).text, /Report Fault \/ Receive for Repair/, 'on the Hardware asset page');
  });

  await t.test('the category suggestion: AI, AI wrong, AI down, AI off; shown only, nothing saved', async () => {
    const ask = async remarks => JSON.parse((await post(admin, '/repairs/api/suggest-category', { remarks, model: 'RPJ Latitude 5440' })).text);
    let r = await ask('Screen flickers after the update');
    assert.deepEqual([r.source, r.category, r.label, r.confidence, r.reason, r.ai.ready], ['ai', 'display', 'Display', 1, '"flickers" points to the screen.', true]);
    assert.match(fake.calls.at(-1).messages[0].content[0].text, /Device: RPJ Latitude 5440\nFault remarks:\n"""Screen flickers/);
    const used = await db.get(`SELECT ok, model FROM ai_usage_log WHERE feature = 'repair' AND user_id = $1 ORDER BY id DESC LIMIT 1`, [users.admin.id]);
    assert.equal(used.ok, true);
    fake.state.reply = { category: 'toaster', confidence: 0.9, reason: 'not a category' };
    r = await ask('Battery drains in an hour');
    assert.deepEqual([r.source, r.category], ['rules', 'battery'], 'an answer outside the 16 categories is refused');
    assert.ok(r.ai_error);
    fake.state.reply = { category: 'display', confidence: 0.8, reason: 'screen' };
    fake.state.error = Object.assign(new Error('overloaded'), { status: 529 });
    r = await ask('Keyboard keys stuck');
    assert.deepEqual([r.source, r.category], ['rules', 'keyboard']);
    assert.match(r.ai_error, /overloaded|busy|try again/i);
    fake.state.error = null;
    await settings.set('ai', 'feature_repair', '0', users.admin.id);
    const before = fake.calls.length;
    r = await ask('Speaker crackles');
    assert.deepEqual([r.source, r.category, r.ai.ready], ['rules', 'audio', false]);
    assert.match(r.ai.reason, /switched off/);
    assert.equal(fake.calls.length, before, 'no call while it is off');
    await settings.set('ai', 'feature_repair', '1', users.admin.id);
    const short = await post(admin, '/repairs/api/suggest-category', { remarks: 'x' });
    assert.equal(short.status, 422);
    assert.match(JSON.parse(short.text).error, /Write the remarks first/);
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM asset_repairs WHERE asset_id = $1', [A1.id])).n, 0, 'nothing saved');
  });

  await t.test('opening a job on a stock asset: Under Repair, In Repair in Stock Inventory, the first step, the checks', async () => {
    const r = await post(admin, `/repairs/jobs/new/${A1.id}`, { fault_category: 'display', fault_other: '', remarks: 'Screen flickers after the update', priority: 'high',
      received_date: day(0), repair_type: '', vendor: '', repair_cost: '', sent_date: '', expected_return_date: '', ai_category: 'display', ai_source: 'ai', ai_confidence: '0.9' });
    assert.equal(r.status, 302);
    job1 = await jobOf(A1.id);
    assert.ok(job1, 'saved');
    assert.match(r.location, new RegExp(`/repairs/jobs/${job1.id}$`));
    assert.match((await admin.get(`/repairs/jobs/${job1.id}`)).text, new RegExp(`Repair job #${job1.id} opened for ${A1.asset_tag}: it shows as Under Repair.*Advice: Warranty claim\\. Still under warranty`));
    assert.deepEqual([job1.stage, job1.fault_category, job1.priority, job1.received_from, job1.version, job1.closed_at], ['received', 'display', 'high', null, 1, null]);
    assert.deepEqual(job1.ai_suggestion, { source: 'ai', category: 'display', confidence: 0.9, kept: true });
    assert.equal(job1.checks.recommendation.action, 'warranty_claim');
    assert.equal(job1.checks.warranty.active, true);
    assert.deepEqual(await cond(A1.id), { status: 'under_repair', fault_category: 'screen', repairs: 0 });
    assert.deepEqual(await asset(A1.id), { status: 'repair', assigned_to: null, label: 'In Repair' });
    const steps = await db.query('SELECT to_status FROM asset_condition_events WHERE asset_id = $1 ORDER BY id', [A1.id]);
    assert.deepEqual(steps.map(s => s.to_status), ['faulty', 'under_repair']);
    const ev = await db.query('SELECT from_stage, to_stage, changes FROM asset_repair_events WHERE repair_id = $1', [job1.id]);
    assert.deepEqual(ev.map(e => [e.from_stage, e.to_stage]), [[null, 'received']]);
    assert.deepEqual(ev[0].changes, { fault: 'Display', priority: 'High', recommendation: 'Warranty claim' });
    assert.ok(await db.get(`SELECT 1 FROM activity_logs WHERE action = 'REPAIR_JOB_OPENED' AND description LIKE $1`, [`Repair job #${job1.id} for ${A1.asset_tag}:%`]));
    assert.deepEqual((await jobs.view(everyone, job1.id)).checks.repeats, [], 'the fault this job recorded is not a repeat of itself');
  });

  await t.test('one open job per asset, and its condition only moves from the job', async () => {
    const again = await post(admin, `/repairs/jobs/new/${A1.id}`, { fault_category: 'battery' });
    assert.equal(again.status, 302);
    assert.match(again.location, new RegExp(`/repairs/jobs/new/${A1.id}$`));
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM asset_repairs WHERE asset_id = $1', [A1.id])).n, 1);
    const form = await admin.get(`/repairs/jobs/new/${A1.id}`);
    assert.equal(form.status, 302, 'the form sends you to the open job');
    assert.match(form.location, new RegExp(`/repairs/jobs/${job1.id}$`));
    await rejects(svc.setStatus(everyone, A1.id, { status: 'repaired' }, users.admin), 409, new RegExp(`open repair job \\(#${job1.id}, Received\\)`));
    const page = (await admin.get(`/repairs/assets/${A1.id}`)).text;
    assert.match(page, /Repair history/);
    assert.match(page, new RegExp(`Repair job <a[^>]+>#${job1.id}</a> is open`));
    assert.match((await admin.get(`/assets/${A1.id}`)).text, new RegExp(`Open job #${job1.id}: Received`));
  });

  await t.test('what is entered is checked', async () => {
    await rejects(jobs.open(everyone, A3.id, { fault_category: 'other', fault_other: '' }, users.admin), 422, /describe the fault/);
    await rejects(jobs.open(everyone, A3.id, { fault_category: 'toaster' }, users.admin), 422, /Choose the fault category/);
    await rejects(jobs.open(everyone, A3.id, {}, users.admin), 422, /Choose the fault category/);
    await rejects(jobs.open(everyone, A3.id, { fault_category: 'ram', received_date: day(3) }, users.admin), 422, /future/);
    await rejects(jobs.open(everyone, A3.id, { fault_category: 'ram', repair_cost: '-5' }, users.admin), 422, /Repair cost/);
    await rejects(jobs.open(everyone, A3.id, { fault_category: 'ram', received_date: day(-1), sent_date: day(-3) }, users.admin), 422, /Sent date is before/);
    await rejects(jobs.open(everyone, A3.id, { fault_category: 'ram', priority: 'asap' }, users.admin), 422, /priority/);
    assert.equal(await jobOf(A3.id), null, 'nothing saved');
    assert.equal(await cond(A3.id), null, 'and the condition untouched');
  });

  await t.test('the workflow: vendor needed, versions, allowed steps, overdue, repaired, back to stock', async () => {
    await rejects(jobs.advance(everyone, job1.id, 'sent_to_vendor', { version: 1 }, users.admin), 422, /enter the vendor/);
    await jobs.advance(everyone, job1.id, 'sent_to_vendor', { version: 1, vendor: 'Dell care', repair_type: 'warranty_claim' }, users.admin);
    let j = await jobOf(A1.id);
    assert.deepEqual([j.stage, j.vendor, j.repair_type, j.version], ['sent_to_vendor', 'Dell care', 'warranty_claim', 2]);
    assert.equal((await jobs.view(everyone, job1.id)).job.sent_on, jobs.today(), 'sent today unless a date is given');
    await rejects(jobs.advance(everyone, job1.id, 'awaiting_parts', { version: 1 }, users.admin), 409, /Someone else changed/);
    await rejects(jobs.advance(everyone, job1.id, 'back_to_stock', { version: 2 }, users.admin), 409, /Sent to Vendor can't go to Back to Stock/);
    await rejects(jobs.update(everyone, job1.id, { version: 2, vendor: 'Dell care' }, users.admin), 422, /Nothing changed/);
    await rejects(jobs.update(everyone, job1.id, { version: 2, expected_return_date: day(-20) }, users.admin), 422, /Expected return date is before the sent date/);
    // Received 12 days ago, sent 10 days ago, due back 2 days ago: overdue.
    const u = await post(admin, `/repairs/jobs/${job1.id}`, { version: '2', received_date: day(-12), sent_date: day(-10), expected_return_date: day(-2), note: 'Dates from the courier slip' });
    assert.equal(u.status, 302);
    j = (await jobs.view(everyone, job1.id)).job;
    assert.deepEqual([j.version, j.received_on, j.expected_on, j.overdue, j.days_open], [3, day(-12), day(-2), true, 12]);
    assert.deepEqual(Object.keys(j.events[0].changes).sort(), ['expected_return_date', 'received_date', 'sent_date']);
    assert.equal(j.events[0].note, 'Dates from the courier slip');

    const d = await jobs.dashboard(everyone, { view: 'overdue', q: 'RPJ-' });
    assert.deepEqual(d.list.map(x => x.id), [job1.id]);
    assert.ok(d.overdue >= 1 && d.total_open >= 1 && d.by_stage.sent_to_vendor >= 1);
    const page = await admin.get('/repairs/jobs?view=overdue&q=RPJ-');
    assert.match(page.text, new RegExp(`#${job1.id}`));
    assert.match(page.text, /overdue/);

    const s = await post(admin, `/repairs/jobs/${job1.id}/stage`, { to: 'repaired', version: '3', repair_cost: '0', returned_date: day(0), repair_type: 'warranty_claim', vendor: 'Dell care', note: 'Panel replaced under warranty' });
    assert.equal(s.status, 302);
    j = await jobOf(A1.id);
    assert.deepEqual([j.stage, Number(j.repair_cost), j.closed_at, j.version], ['repaired', 0, null, 4]);
    assert.deepEqual(await cond(A1.id), { status: 'repaired', fault_category: 'screen', repairs: 1 });
    assert.deepEqual(await asset(A1.id), { status: 'available', assigned_to: null, label: 'Repaired' });
    assert.match((await admin.get(`/repairs/jobs/${job1.id}`)).text, /Moved to Repaired\. The asset shows as Repaired/);

    await jobs.advance(everyone, job1.id, 'back_to_stock', { version: 4, note: 'Tested OK' }, users.admin);
    j = await jobOf(A1.id);
    assert.equal(j.stage, 'back_to_stock');
    assert.ok(j.closed_at);
    assert.equal((await cond(A1.id)).status, 'available');
    assert.equal(await jobs.openFor(A1.id), null);
    await rejects(jobs.update(everyone, job1.id, { version: 5, vendor: 'x' }, users.admin), 409, /closed/);
    await rejects(jobs.advance(everyone, job1.id, 'scrapped', { version: 5, note: 'no' }, users.admin), 409, /closed/);
    const all = (await jobs.forAsset(A1.id)).jobs[0].events.map(e => e.to_stage).reverse();
    assert.deepEqual(all, ['received', 'sent_to_vendor', 'sent_to_vendor', 'repaired', 'back_to_stock']);
    assert.match((await admin.get(`/repairs/jobs/${job1.id}`)).text, /Sent to Vendor → Repaired/);
  });

  await t.test('a checked-out asset is checked in first, and Returned to User checks it out to them again', async () => {
    await require('../src/services/assetService').checkoutAsset(A2.id, { user_id: users.holder.id }, users.admin);
    const form = await admin.get(`/repairs/jobs/new/${A2.id}`);
    assert.match(form.text, /Checked out to <b>RPJ holder<\/b>\. Saving checks it in first/);
    const r = await jobs.open(everyone, A2.id, { fault_category: 'battery', remarks: 'Battery swollen', received_from: String(users.holder.id) }, users.admin);
    assert.deepEqual(await asset(A2.id), { status: 'repair', assigned_to: null, label: 'In Repair' });
    assert.deepEqual(await cond(A2.id), { status: 'under_repair', fault_category: 'battery', repairs: 0 });
    let j = await jobOf(A2.id);
    assert.equal(j.received_from, users.holder.id);
    await jobs.advance(everyone, r.id, 'repaired', { version: 1, repair_cost: '4500', vendor: 'Local shop', repair_type: 'in_house' }, users.admin);
    await jobs.advance(everyone, r.id, 'returned_to_user', { version: 2 }, users.admin);
    j = await jobOf(A2.id);
    assert.equal(j.stage, 'returned_to_user');
    assert.ok(j.closed_at);
    assert.equal((await asset(A2.id)).assigned_to, users.holder.id, 'back with the employee');
    assert.equal((await cond(A2.id)).status, 'available');
    const month = jobs.today().slice(0, 7);
    const d = await jobs.dashboard(everyone, { view: 'closed', q: 'RPJ-' });
    assert.ok(d.cost_by_month.find(m => m.month === month).cost >= 4500);
    assert.ok(d.cost_12m >= 4500);
    assert.ok(d.list.some(x => x.id === r.id));
  });

  await t.test('scrapped needs a reason, and a scrapped asset takes no new job', async () => {
    const r = await jobs.open(everyone, A3.id, { fault_category: 'motherboard', remarks: 'Dead, no power' }, users.admin);
    const s = await post(admin, `/repairs/jobs/${r.id}/stage`, { to: 'diagnosing', version: '1' });
    assert.equal(s.status, 302);
    assert.equal((await jobOf(A3.id)).stage, 'diagnosing');
    await rejects(jobs.advance(everyone, r.id, 'scrapped', { version: 2, note: '' }, users.admin), 422, /write why/);
    await jobs.advance(everyone, r.id, 'scrapped', { version: 2, note: 'Board is beyond repair' }, users.admin);
    assert.equal((await cond(A3.id)).status, 'scrapped');
    assert.ok((await jobOf(A3.id)).closed_at);
    await rejects(jobs.open(everyone, A3.id, { fault_category: 'ram' }, users.admin), 409, /scrapped/);
  });

  await t.test('the checks: warranty, repeat failures on the asset and the model, repair or replace', async () => {
    // This asset: its earlier fault (the job above) is flagged.
    const f = await jobs.formFor(everyone, A1.id);
    assert.ok(f.checks.repeats.some(x => x.kind === 'asset' && /Repeat failure: 1 earlier fault/.test(x.text)));
    // The model across the fleet: three other units with keyboard faults.
    for (const u of FLEET.slice(0, 3)) await jobs.open(everyone, u.id, { fault_category: 'keyboard', remarks: 'Keys not working' }, users.admin);
    const c = await jobs.checks(await loaded(FLEET[3].id), { category: 'keyboard' });
    const model = c.repeats.find(x => x.kind === 'model');
    assert.ok(model, 'the model pattern is flagged');
    assert.match(model.text, /Pattern: 3 other RPJ Fleet 9 units \(of 4\) had a Keyboard fault/);
    assert.deepEqual((await jobs.checks(await loaded(FLEET[3].id), { category: 'audio' })).repeats.filter(x => x.kind === 'model'), [], 'not for another fault');
    // Repair or replace, out of warranty: 50,000 on an 85,000 laptop is 59%, over the 50% limit.
    const old = await loaded(OLD.id);
    let rec = (await jobs.checks(old, { category: 'motherboard', cost: 50000 })).recommendation;
    assert.deepEqual([rec.action, rec.share, rec.limit_pct, rec.estimate_is_typical], ['replace', 59, 50, false]);
    assert.match(rec.reasons[0], /59% of the price \(₹85,000\), over the 50% limit/);
    await settings.set('ai', 'repair_replace_pct', '70', users.admin.id);
    rec = (await jobs.checks(old, { category: 'motherboard', cost: 50000 })).recommendation;
    assert.deepEqual([rec.action, rec.limit_pct], ['repair', 70], 'the limit is a setting');
    await settings.set('ai', 'repair_replace_pct', '50', users.admin.id);
    rec = (await jobs.checks(old, { category: 'os_software', cost: 50000 })).recommendation;
    assert.equal(rec.action, 'repair', 'software faults are repaired');
    rec = (await jobs.checks(old, { category: 'motherboard' })).recommendation;
    assert.equal(rec.estimate_is_typical, true, 'no cost entered: a typical one');
    const viaApi = JSON.parse((await admin.get(`/repairs/api/job-checks/${OLD.id}?category=motherboard&cost=50000`)).text);
    assert.equal(viaApi.recommendation.action, 'replace');
    assert.equal(viaApi.warranty.active, false);
    assert.match(viaApi.warranty.text, /Warranty ended/);
    const inWarranty = JSON.parse((await admin.get(`/repairs/api/job-checks/${FLEET[3].id}?category=keyboard`)).text);
    assert.equal(inWarranty.recommendation.action, 'warranty_claim');
    assert.match(inWarranty.warranty.text, /Still under warranty until .*raise a warranty claim/);
  });

  await t.test('the dashboard: open by stage, most common faults by model, the list and its views', async () => {
    const d = await jobs.dashboard(everyone, { view: 'open', q: 'RPJ-' });
    assert.equal(d.list.length, 3, 'the three fleet jobs are open');
    assert.ok(d.by_stage.received >= 3);
    const top = d.common_faults.find(p => p.model === 'RPJ Fleet 9');
    assert.deepEqual([top.category, top.label, top.jobs], ['keyboard', 'Keyboard', 3]);
    assert.equal((await jobs.dashboard(everyone, { view: 'all', q: 'RPJ-' })).list.length, 6);
    assert.equal((await jobs.dashboard(everyone, { view: 'received', q: 'RPJ Fleet' })).list.length, 3, 'by stage, searching the model');
    assert.equal((await jobs.dashboard(everyone, { view: 'nonsense', q: 'RPJ-' })).view, 'open');
    const page = await admin.get('/repairs/jobs?q=RPJ-');
    assert.match(page.text, /RPJ Fleet 9/);
    assert.match(page.text, /Received · \d+/);
    const none = await admin.get('/repairs/jobs?q=RPJ-nothing-matches');
    assert.match(none.text, /No repair jobs match/);
    const one = await admin.get(`/repairs/jobs/${d.list[0].id}`);
    assert.equal(one.status, 200);
    assert.match(one.text, /Move it on/);
    assert.match(one.text, /Edit details/);
    assert.equal((await employee.get(`/repairs/jobs/${d.list[0].id}`)).status, 403);
    assert.equal((await admin.get('/repairs/jobs/999999999')).status, 404);
  });
});
