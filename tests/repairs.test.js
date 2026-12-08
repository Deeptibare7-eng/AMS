// Faulty & Repairs on a test database, through the real app: setting a condition (stock status,
// label, ledger, lifecycle history, AI tag and advice, the team told), the rules (remarks,
// transitions, scrapped, checked-out assets), SPOC scope, Faulty / Under Repair / Repaired /
// Poor-health laptops kept from New Joinees (agent drafts, the reviewer's pick, approval), Asset
// Planning, Laptop Predictions and the SPOC workspace, the warning before any other checkout,
// check-ins as Damaged, the lifecycle, the dashboard and plain-English search, the stock forecast,
// exports and the daily likely-to-fail check.
// Needs a test database: node tools/setup-test-db.js (skipped without one).
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { after } = test;

after(async () => { await require('../src/core/db').pool.end().catch(() => {}); });

const PASSWORD = 'Repairs-Test-Pass-2026!';
const EMAIL = n => `rpr-${n}@hams.test`;
const TYPES = ['repair_faulty', 'repair_risk'];
const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

// Everything is named RPR… / rpr-…@hams.test. Lifecycle history rows stay (append-only by design).
async function cleanup(db) {
  const assets = `SELECT id FROM assets WHERE asset_tag LIKE 'RPR-%'`;
  await db.run(`DELETE FROM notifications WHERE type = ANY($1::text[]) OR user_id IN (SELECT id FROM users WHERE email LIKE 'rpr-%@hams.test')`, [TYPES]);
  await db.run(`DELETE FROM email_log WHERE type = ANY($1::text[])`, [TYPES]).catch(() => {});
  await db.run(`DELETE FROM settings WHERE group_key = 'repairs'`);
  await db.run(`DELETE FROM new_joinees WHERE employee_id LIKE 'RPR%'`);
  await db.run(`DELETE FROM stock_movements WHERE module_key = 'assets' AND item_id IN (${assets})`);
  await db.run(`DELETE FROM assignments WHERE asset_id IN (${assets})`);
  await db.run(`DELETE FROM assets WHERE asset_tag LIKE 'RPR-%'`); // their conditions and history go with them
  await db.run(`DELETE FROM site_spocs WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'rpr-%@hams.test' OR employee_id LIKE 'RPR%')`);
  await db.run(`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'rpr-%@hams.test' OR employee_id LIKE 'RPR%')`);
  await db.run(`DELETE FROM users WHERE email LIKE 'rpr-%@hams.test' OR employee_id LIKE 'RPR%'`);
  await db.run(`DELETE FROM locations WHERE name LIKE 'RPR %'`);
}

let seq = 0;
// A free laptop in a site's stock (Machine Name "<code> IT Stock"). o: site, model, bought.
async function laptop(db, o = {}) {
  seq += 1;
  const code = { Powai: 'L&T', Bangalore: 'BL' }[o.site || 'Powai'];
  const cat = (await db.get(`SELECT id FROM asset_categories WHERE name = 'Laptop'`)).id;
  const label = (await db.get(`SELECT id FROM status_labels WHERE name = 'In Stock'`)).id;
  const tag = `RPR-${String(Date.now()).slice(-6)}-${seq}`;
  return db.get(`INSERT INTO assets (asset_tag, label_token, name, serial_number, model_number, category_id, status, status_label_id,
      purchase_date, warranty_expiry, purchase_cost, custom_fields_data)
    VALUES ($1::text, md5($1::text), $2, $3, $2, $4, 'available', $5, $6, $7, 85000, $8) RETURNING *`,
  [tag, o.model || 'ThinkPad T14', `SNRPR${seq}${String(Date.now()).slice(-5)}`, cat, label,
    o.bought || day(-365), day(2 * 365),
    JSON.stringify({ 'Machine Name': `${code} IT Stock 01/10/26`, Processor: 'Intel Core i7-1265U', 'RAM Size (GB)': '16' })]);
}

// A new joinee as New Joinees imports one (a pending users row plus the joinee).
async function joinee(db, o) {
  seq += 1;
  const emp = `RPR${String(Date.now()).slice(-5)}${seq}`;
  const u = await db.get(`INSERT INTO users (uuid, employee_id, name, email, password, role, status, location_id)
    VALUES (md5($1)::uuid, $1, $2, $3, 'x', 'employee', 'pending', $4) RETURNING id`, [emp, `RPR Joinee ${seq}`, `rpr-joinee${seq}@hams.test`, o.location_id]);
  return db.get(`INSERT INTO new_joinees (user_id, employee_id, name, location_id, date_of_joining, designation)
    VALUES ($1, $2, $3, $4, $5, 'Engineer') RETURNING *`, [u.id, emp, `RPR Joinee ${seq}`, o.location_id, o.doj || day(7)]);
}

async function workbook(b, url) {
  const res = await fetch(b.base + url, { headers: { cookie: [...b.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
  assert.equal(res.status, 200, url);
  assert.match(res.headers.get('content-type'), /spreadsheetml/);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const sheet = name => { const rows = []; wb.getWorksheet(name).eachRow(r => rows.push(r.values.slice(1))); return rows; };
  return { names: wb.worksheets.map(w => w.name), sheet };
}

test('Faulty & Repairs on the test database', { concurrency: false }, async t => {
  const why = await env.unavailable();
  if (why) return t.skip(why);
  const db = require('../src/core/db');
  const svc = require('../src/services/repairs');
  const repo = require('../src/services/repairs/repo');
  const { ALL } = require('../src/services/repairs/scope');
  const joinees = require('../src/services/newJoineeService');
  await cleanup(db);
  await db.run(`UPDATE modules SET is_active = TRUE WHERE name = 'repairs'`);
  require('../src/services/moduleService').clearCache();
  repo.installed.reset();
  // SPOCs have what employees have (location_spocs.sql copies it, but on a new database it runs before
  // the seed creates the employee role).
  await db.run(`INSERT INTO role_permissions (role_id, permission_id) SELECT s.id, rp.permission_id FROM roles s JOIN roles e ON e.name = 'employee'
    JOIN role_permissions rp ON rp.role_id = e.id WHERE s.name = 'location_spoc' ON CONFLICT DO NOTHING`);
  const one = async (sql, p) => (await db.get(sql + ' RETURNING id', p)).id;
  const loc = { powai: await one(`INSERT INTO locations (name, city) VALUES ('RPR Powai', 'Mumbai')`), blr: await one(`INSERT INTO locations (name, city) VALUES ('RPR Bangalore', 'Bangalore')`) };
  const user = (n, role) => env.ensureUser({ email: EMAIL(n), name: `RPR ${n}`, role, password: PASSWORD });
  const users = { admin: await user('admin', 'super_admin'), spocA: await user('spoc-powai', 'location_spoc'), spocB: await user('spoc-blr', 'location_spoc'), employee: await user('employee', 'employee') };
  await db.run(`INSERT INTO site_spocs (user_id, name, site) VALUES ($1, 'RPR spoc-powai', 'Powai'), ($2, 'RPR spoc-blr', 'Bangalore')`, [users.spocA.id, users.spocB.id]);
  const P1 = await laptop(db, { model: 'Latitude 5440' });
  const P2 = await laptop(db, { model: 'Latitude 5440' });
  const P3 = await laptop(db, { model: 'Latitude 5440' });
  const P4 = await laptop(db, { model: 'ThinkPad T14' });
  const B1 = await laptop(db, { site: 'Bangalore' });
  const app = await env.startApp();
  t.after(async () => { await app.close(); await cleanup(db); });
  const login = async u => { const b = new env.Browser(app.base); await b.login(u.email, PASSWORD); return b; };
  const [admin, spocA, spocB, employee] = await Promise.all(['admin', 'spocA', 'spocB', 'employee'].map(k => login(users[k])));
  const post = async (b, url, form = {}) => b.post(url, { _csrf: await b.csrf('/profile'), ...form });
  const asset = id => db.get('SELECT a.status, a.assigned_to, sl.name AS label FROM assets a LEFT JOIN status_labels sl ON sl.id = a.status_label_id WHERE a.id = $1', [id]);
  const cond = id => db.get('SELECT * FROM asset_conditions WHERE asset_id = $1', [id]);
  const lastEvent = id => db.get('SELECT * FROM asset_condition_events WHERE asset_id = $1 ORDER BY id DESC LIMIT 1', [id]);
  const everyone = { view: ALL, act: ALL };
  const rejects = (p, status, re) => assert.rejects(p, e => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });
  const pool = async () => (await joinees.allocationOptions()).laptops.map(l => l.id);

  await t.test('who may open it: the Asset Management Team and SPOCs, not employees', async () => {
    const page = await admin.get('/repairs');
    assert.equal(page.status, 200);
    assert.match(page.text, /Faulty &amp; Repairs/);
    assert.equal((await spocA.get('/repairs')).status, 200);
    assert.equal((await employee.get('/repairs')).status, 403);
    assert.match((await admin.get('/dashboard')).text, /href="[^"]*\/repairs"/, 'in the menu');
  });

  await t.test('marking a laptop Faulty: stock status and label, ledger, lifecycle history, AI tag and advice, team told', async () => {
    const r = await post(admin, `/repairs/assets/${P1.id}/status`, { status: 'faulty', remarks: 'Battery drains in 20 minutes' });
    assert.equal(r.status, 302);
    assert.match((await admin.get(`/repairs/assets/${P1.id}`)).text, /Marked Faulty\. Stock Inventory shows it as Faulty\. Fault: Battery \(AI, \d+% sure\)\. AI advice: Repair\./);
    assert.deepEqual(await asset(P1.id), { status: 'damaged', assigned_to: null, label: 'Faulty' });
    const e = await lastEvent(P1.id);
    assert.deepEqual([e.from_status, e.to_status, e.fault_category, e.tag_source, e.site, e.updated_by], ['available', 'faulty', 'battery', 'ai', 'Powai', users.admin.id]);
    assert.equal(e.advice.action, 'repair', 'in warranty');
    assert.deepEqual([(await cond(P1.id)).status, (await cond(P1.id)).faults], ['faulty', 1]);
    const moved = await db.get(`SELECT movement_type, reason FROM stock_movements WHERE module_key = 'assets' AND item_id = $1 ORDER BY id DESC LIMIT 1`, [P1.id]);
    assert.deepEqual(moved, { movement_type: 'damaged', reason: 'Condition: Faulty (Battery)' });
    const life = await db.get(`SELECT event_type, title, detail, actor_name FROM asset_lifecycle_events WHERE asset_id = $1 ORDER BY id DESC LIMIT 1`, [P1.id]);
    assert.deepEqual([life.event_type, life.title, life.actor_name], ['condition_faulty', 'Marked faulty', 'RPR admin']);
    assert.match(life.detail, /Battery fault · Battery drains in 20 minutes · AI advice: Repair · Powai/);
    const told = await db.query(`SELECT subject FROM notifications WHERE user_id = $1 AND type = 'repair_faulty'`, [users.admin.id]);
    assert.equal(told.length, 1);
    assert.match(told[0].subject, new RegExp(`Faulty: ${P1.asset_tag} at Powai`));
  });

  await t.test('rules: remarks for a fault, allowed changes only, checked-out assets are checked in first', async () => {
    await rejects(svc.setStatus(everyone, P2.id, { status: 'faulty' }, users.admin), 422, /Describe the fault/);
    await rejects(svc.setStatus(everyone, P2.id, { status: 'repaired' }, users.admin), 409, /Available can't go to Repaired/);
    await rejects(svc.setStatus(everyone, P1.id, { status: 'faulty', remarks: 'again' }, users.admin), 409, /already Faulty/);
    await post(admin, `/assets/${P2.id}/checkout`, { user_id: users.employee.id });
    assert.equal((await asset(P2.id)).assigned_to, users.employee.id);
    await rejects(svc.setStatus(everyone, P2.id, { status: 'faulty', remarks: 'screen dead' }, users.admin), 409, /check it in first/);
    await post(admin, `/assets/${P2.id}/checkin`, { checkin_condition: 'good' });
    assert.equal(await cond(P2.id), null, 'a good check-in records nothing');
  });

  await t.test('SPOCs: only at their own site', async () => {
    assert.equal((await spocB.get(`/repairs/assets/${P1.id}`)).status, 404);
    assert.equal((await post(spocB, `/repairs/assets/${P1.id}/status`, { status: 'under_repair' })).status, 404);
    await post(spocA, `/repairs/assets/${P1.id}/status`, { status: 'under_repair', vendor: 'Dell service', remarks: 'sent to Dell' });
    assert.deepEqual(await asset(P1.id), { status: 'repair', assigned_to: null, label: 'In Repair' });
    const e = await lastEvent(P1.id);
    assert.deepEqual([e.to_status, e.vendor, e.updated_by, e.fault_category], ['under_repair', 'Dell service', users.spocA.id, 'battery'], 'the fault type is kept');
  });

  await t.test('Repaired: back in stock, never for new joinees, others only after the warning', async () => {
    await post(spocA, `/repairs/assets/${P1.id}/status`, { status: 'repaired', repair_cost: '3500', vendor: 'Dell service' });
    assert.deepEqual(await asset(P1.id), { status: 'available', assigned_to: null, label: 'Repaired' });
    assert.equal((await cond(P1.id)).repairs, 1);
    // New Joinees, Asset Planning, Laptop Predictions and the SPOC workspace leave it out.
    assert.ok(!(await pool()).includes(P1.id) && (await pool()).includes(P2.id));
    const ap = require('../src/services/assetPlanningService');
    const unit = (await ap.loadInventory(await ap.loadConfig(), day(0).slice(0, 7))).units.find(u => u.id === P1.id);
    assert.deepEqual([unit.usable, unit.reason], [false, 'Faulty, under repair or repaired (not for new joiners)']);
    const li = require('../src/services/laptopInventoryService');
    const inv = await li.getLaptopInventory({ refresh: true });
    const ri = inv.dims.reasons.indexOf('Faulty, under repair or repaired');
    assert.ok(ri >= 0 && inv.groups.some(g => g[7] === ri && g[5] === 0 && g[8] >= 1), 'Laptop Predictions: not available, with the reason');
    await assert.rejects(require('../src/services/locationSpocService').assertAllocatable('Powai', P1.id), /held for a new joiner/);
    const page = (await admin.get(`/assets/${P1.id}`)).text;
    assert.match(page, /Condition &amp; repairs/);
    assert.match(page, /name="condition_ack"/);
    await rejects(require('../src/services/assetService').checkoutAsset(P1.id, { user_id: users.employee.id, for_new_joinee: 1, condition_ack: '1' }, users.admin),
      409, /can't go to a new joinee/);
    await post(admin, `/assets/${P1.id}/checkout`, { user_id: users.employee.id });
    assert.equal((await asset(P1.id)).assigned_to, null, 'not without the warning confirmed');
    await post(admin, `/assets/${P1.id}/checkout`, { user_id: users.employee.id, condition_ack: '1' });
    assert.equal((await asset(P1.id)).assigned_to, users.employee.id);
  });

  await t.test('a check-in as Damaged is a fault; the lifecycle and the asset history show each change once', async () => {
    await post(admin, `/assets/${P1.id}/checkin`, { checkin_condition: 'damaged', checkin_notes: 'screen cracked after a fall' });
    const c = await cond(P1.id);
    assert.deepEqual([c.status, c.faults, c.fault_category], ['faulty', 2, 'screen']);
    assert.equal((await lastEvent(P1.id)).source, 'checkin');
    assert.deepEqual(await asset(P1.id), { status: 'damaged', assigned_to: null, label: 'Faulty' });
    assert.deepEqual((await svc.lifecycle(P1.id)).map(s => s.stage), ['Procured', 'Faulty', 'Under Repair', 'Repaired', 'Reallocated', 'Returned', 'Faulty']);
    const row = await db.get('SELECT * FROM assets WHERE id = $1', [P1.id]);
    const titles = (await require('../src/services/assetLifecycleService').timeline(row)).events.map(e => e.title);
    for (const want of ['Marked faulty', 'Sent for repair', 'Repaired']) assert.equal(titles.filter(x => x === want).length, 1, want);
    assert.ok(!titles.some(x => /^Asset condition/i.test(x)), 'no duplicate audit line');
    assert.ok(!titles.some(x => x === 'Stock: repair returned'), 'no duplicate ledger line');
  });

  await t.test('New Joinees: the agent drafts the healthiest fitting laptop, re-drafts when it turns faulty, refuses Poor-health and repaired ones', async () => {
    for (let i = 0; i < 3; i++) {
      await svc.setStatus(everyone, P4.id, { status: 'faulty', remarks: 'screen flickers' }, users.admin);
      await svc.setStatus(everyone, P4.id, { status: 'repaired' }, users.admin);
      await svc.setStatus(everyone, P4.id, { status: 'available' }, users.admin);
    }
    assert.equal((await svc.assetSummary(P4.id)).health.band, 'poor');
    assert.ok(!(await pool()).includes(P4.id), 'Poor health: not offered');
    const j = await joinee(db, { location_id: loc.powai });
    await joinees.ensureDrafts();
    const drafted = (await db.get('SELECT draft_laptop_asset_id AS id FROM new_joinees WHERE id = $1', [j.id])).id;
    assert.ok([P2.id, P3.id].includes(drafted), `P2 or P3, not ${drafted}`);
    await svc.setStatus(everyone, drafted, { status: 'faulty', remarks: 'keyboard keys stuck' }, users.admin);
    const now = await db.get('SELECT draft_laptop_asset_id AS id, version FROM new_joinees WHERE id = $1', [j.id]);
    assert.equal(now.id, drafted === P2.id ? P3.id : P2.id, 'drafted again');
    await rejects(joinees.saveReview(j.id, { laptop_asset_id: P4.id }, users.admin, { version: now.version }), 422, /in Poor health \(Faulty & Repairs\)/);
    // A person's draft that turned faulty can't be approved.
    await svc.setStatus(everyone, now.id, { status: 'faulty', remarks: 'battery not charging' }, users.admin);
    await db.run(`UPDATE new_joinees SET draft_laptop_asset_id = $1, draft_source = 'manual', allocation_status = 'draft' WHERE id = $2`, [now.id, j.id]);
    await assert.rejects(joinees.approveAllocation(j.id, users.admin), /Faulty: it can't go to a new joinee|Only available assets/);
    assert.equal((await asset(now.id)).assigned_to, null);
  });

  await t.test('the dashboard: counts, forecast, plain-English search, insights, quick find, the AI tag', async () => {
    await svc.setStatus(everyone, B1.id, { status: 'faulty', remarks: 'battery swollen' }, users.admin);
    await joinee(db, { location_id: loc.blr, doj: day(5) });
    await joinees.ensureDrafts();
    const d = await svc.dashboard(everyone);
    assert.ok(d.counts.faulty >= 4 && d.counts.poor >= 1, JSON.stringify(d.counts));
    const blr = d.forecast.find(r => r.site === 'Bangalore');
    assert.deepEqual([blr.for_joinees, blr.faulty, blr.waiting, blr.status], [0, 1, 1, 'short']);
    assert.ok(d.insights.model.some(g => g.name === 'ThinkPad T14' && g.faults >= 3 && g.top === 'Screen'), JSON.stringify(d.insights.model));
    const asked = (await admin.get('/repairs?ask=' + encodeURIComponent('laptops repaired 3 times in Powai'))).text;
    assert.match(asked, /Repaired 3 times/);
    assert.match(asked, new RegExp(P4.asset_tag));
    assert.match((await admin.get('/repairs/find?code=' + encodeURIComponent(P4.serial_number))).location, new RegExp(`/repairs/assets/${P4.id}$`));
    assert.equal(JSON.parse((await spocA.get('/repairs/api/tag?text=' + encodeURIComponent('keys not typing'))).text).category, 'keyboard');
    assert.doesNotMatch((await spocB.get('/repairs?status=all')).text, new RegExp(P1.asset_tag), 'SPOCs see their sites only');
  });

  await t.test('exports, the daily check and scrapped', async () => {
    const rows = (await workbook(admin, '/repairs/export/history')).sheet('Repair history');
    assert.ok(rows.some(r => r[1] === P1.asset_tag && r[8] === 'Under Repair' && r[13] === 'Dell service'));
    const l = await workbook(admin, `/repairs/export/lifecycle?asset=${P1.id}`);
    assert.deepEqual(l.names, ['Assets', 'Lifecycle']);
    assert.match(await svc.dailyWatch(), /new laptop\(s\) likely to fail reported/);
    assert.match((await db.get(`SELECT message FROM notifications WHERE user_id = $1 AND type = 'repair_risk'`, [users.admin.id])).message, new RegExp(P4.asset_tag));
    assert.match(await svc.dailyWatch(), /nothing new to report/);
    await svc.setStatus(everyone, P4.id, { status: 'scrapped', remarks: 'worn out' }, users.admin);
    assert.deepEqual(await asset(P4.id), { status: 'archived', assigned_to: null, label: 'Scrapped' });
    await rejects(svc.setStatus(everyone, P4.id, { status: 'available' }, users.admin), 409, /scrapped is final/);
  });
});

test('only src/services/repairs/ reads the condition tables', () => {
  const root = path.join(__dirname, '..', 'src');
  const offenders = [];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|ejs)$/.test(e.name) && !p.includes(path.join('services', 'repairs') + path.sep)
        && /asset_condition(s|_events)\b/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(root, p));
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});
