// AI Phase 2 on a test database: Recommended Assets for a new joinee (role fit, then the oldest
// stock first, then condition and warranty, then the same office), the AI's one-line reasons with a
// fake Claude (no key, no cost) and the rule-based fallback when the AI is off, one-click Assign
// through the existing approval, and the Idle Inventory count.
// The pure helpers run without a database; the rest needs one: node tools/setup-test-db.js.
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const { after } = test;

after(async () => { await require('../src/core/db').pool.end().catch(() => {}); });

const rec = require('../src/ai/automation/joinees');
const PASSWORD = 'Aij-Test-Pass-2026!';
const EMAIL = n => `aij-${n}@hams.test`;
const DAY = 864e5;
const iso = n => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
// Machine Name stock date n days ago, day first: "dd/mm/yyyy".
const ddmmyyyy = n => { const [y, m, d] = iso(n).split('-'); return `${d}/${m}/${y}`; };

test('Recommended Assets helpers (no database)', async t => {
  await t.test('the stock date in Machine Name, day first', () => {
    assert.equal(rec.machineStockDate('MS-ITSTOCK ON 28/04/2026'), '2026-04-28');
    assert.equal(rec.machineStockDate('USIT-STOCK-03/11/2025'), '2025-11-03');
    assert.equal(rec.machineStockDate('L&T IT Stock 01/10/26'), '2026-10-01');
    assert.equal(rec.machineStockDate('L&T IT Stock 31/02/2026'), null, 'no such day');
    assert.equal(rec.machineStockDate(`L&T IT Stock ${ddmmyyyy(5)}`), null, 'not in the future');
    assert.equal(rec.machineStockDate('LAPTOP-7Q2K'), null, 'a host name, not stock');
    assert.equal(rec.machineStockDate(null), null);
  });

  await t.test('in stock since: the later of the Machine Name date and the last return, else the register date', () => {
    assert.deepEqual(rec.stockSince({ machine: 'MS-ITSTOCK ON 28/04/2026', last_returned: '2026-06-01', created_on: '2024-01-01' }),
      { date: '2026-06-01', from: 'last returned' });
    assert.deepEqual(rec.stockSince({ machine: 'MS-ITSTOCK ON 28/04/2026', last_returned: '2025-06-01', created_on: '2024-01-01' }),
      { date: '2026-04-28', from: 'stock date in Machine Name' });
    assert.deepEqual(rec.stockSince({ machine: 'LAPTOP-7Q2K', last_returned: null, created_on: '2024-01-01' }),
      { date: '2024-01-01', from: 'added to the register' });
  });

  await t.test('warranty left in plain words', () => {
    assert.deepEqual(rec.warrantyText(null), { days: null, text: 'warranty not recorded' });
    assert.deepEqual(rec.warrantyText('2026-01-10', '2026-02-01'), { days: -22, text: 'warranty ended 2026-01-10' });
    assert.deepEqual(rec.warrantyText('2026-02-11', '2026-02-01'), { days: 10, text: '10 days of warranty left' });
    assert.equal(rec.warrantyText('2027-02-01', '2026-02-01').text, '12 months of warranty left');
  });

  await t.test('an invoice\'s stock site is written as the register writes Machine Name, and reads back as that site', () => {
    const stock = require('../src/services/stockSiteService');
    const invoices = require('../src/ai/automation/invoices');
    assert.equal(stock.machineNameFor('Powai', '2026-12-07'), 'TX-ITSTOCK ON 07/12/2026');
    assert.equal(stock.machineNameFor('Wilco Chennai', '2026-01-05'), 'Chennai wilco IT stock 05/01/2026');
    for (const site of Object.keys(stock.STOCK_CODES)) {
      const m = stock.machineNameFor(site, '2026-03-09');
      assert.equal(stock.describeLaptop({ machine: m }).site, site, m);
      assert.equal(rec.machineStockDate(m), '2026-03-09', m);
    }
    assert.equal(stock.machineNameFor('Atlantis', '2026-03-09'), null);
    assert.equal(stock.machineNameFor('Powai', '09/03/2026'), null);
    assert.equal(invoices.cleanPayload({ stock_site: 'Powai' }).head.stock_site, 'Powai');
    for (const bad of ['Atlantis', 'toString', '', undefined]) assert.equal(invoices.cleanPayload({ stock_site: bad }).head.stock_site, null, String(bad));
  });

  await t.test('redeployment rules: move to a site whose joinees have no laptop, from the biggest usable surplus; flag big idle categories', () => {
    const site = (name, o) => ({ site: name, idle_laptops: 0, usable_idle_laptops: 0, oldest_idle_days: 0, usable_laptops_free: 0, joinees_waiting: 0, joinees_without_laptop: 0, ...o });
    const facts = { idle_days: 30, idle_total: 0, idle_over_180: 0,
      sites: [site('Powai', { joinees_waiting: 3, joinees_without_laptop: 3 }), site('Bangalore', { idle_laptops: 12, usable_idle_laptops: 9, usable_laptops_free: 9, oldest_idle_days: 400 }),
        site('Chennai', { idle_laptops: 1, usable_idle_laptops: 1, usable_laptops_free: 1, joinees_waiting: 1, joinees_without_laptop: 1 })],
      idle_by_category: [{ category: 'Laptop', idle: 13 }, { category: 'VM', idle: 1760 }, { category: 'Monitor', idle: 4 }] };
    const out = rec.ruleSuggestions(facts);
    assert.deepEqual(out.map(x => [x.kind, x.from_site, x.to_site, x.count]), [['move', 'Bangalore', 'Powai', 3], ['surplus', 'Bangalore', '', 0], ['review', '', '', 0]]);
    assert.match(out[0].text, /^Move 3 idle laptops from Bangalore stock to Powai: 3 joinees there have no usable laptop, while Bangalore has 9 usable idle for over 30 days\./);
    assert.match(out[1].text, /^Bangalore has 6 usable laptops idle/);
    assert.match(out[2].text, /^1,760 VM items idle for over 30 days/);
    assert.deepEqual(rec.ruleSuggestions({ ...facts, sites: [site('Powai', { usable_idle_laptops: 2, usable_laptops_free: 2 })], idle_by_category: [] }), [], 'nothing to suggest');
  });

  await t.test('role fit tiers', () => {
    const consultant = { premiumOnly: false, laptops: ['ThinkPad X1', 'T14 Gen', 'ThinkPad-T14'] };
    const avp = { premiumOnly: true, laptops: ['MacBook Pro 14'] };
    assert.deepEqual(rec.fitOf(consultant, { model: 'ThinkPad T14 Gen 3' }), { tier: 0, preferred: true });
    assert.equal(rec.fitOf(consultant, { model: 'Latitude 5440' }).tier, 1);
    assert.equal(rec.fitOf(consultant, { model: 'MacBook Air', premium: true }).tier, 2);
    assert.equal(rec.fitOf(avp, { model: 'MacBook Air', premium: true }).tier, 1);
    assert.equal(rec.fitOf(avp, { model: 'Latitude 5440' }).tier, 3);
  });

  await t.test('order: role fit, then the oldest stock (by month), then condition, warranty, same office', () => {
    const it = (id, o) => ({ id, fit: { tier: 0 }, days_in_stock: 40, grade: 'good', health: null, warranty_days: 700, same_location: false, ...o });
    const items = [
      it(1, { fit: { tier: 1 }, days_in_stock: 400 }),            // older, but a weaker role fit
      it(2),
      it(3, { days_in_stock: 100 }),                             // the oldest preferred laptop
      it(4, { same_location: true }),                            // same month and warranty as 2: same office wins
      it(5, { days_in_stock: 45, grade: 'acceptable' }),          // same month as 2, but Acceptable
      it(6, { warranty_days: 900 }),                             // more warranty
      it(7, { health: 'fair' })
    ];
    assert.deepEqual(items.sort(rec.compare).map(x => x.id), [3, 6, 4, 2, 7, 5, 1]);
  });
});

// A fake Claude that answers the reasons request from the facts it was sent (plus a laptop it was
// not sent, which must be dropped), so the test does not depend on other stock in the database.
function fakeClaude() {
  const calls = [];
  const state = { error: null };
  const respond = async body => {
    calls.push(body);
    if (state.error) throw state.error;
    const text = body.messages[0].content[0].text;
    const facts = JSON.parse(text.slice(text.indexOf('\n') + 1));
    if (text.startsWith('Suggest redeployment')) {
      // One good move, one unknown site, one count too big, one other idea.
      const from = facts.sites.find(x => x.usable_idle_laptops >= 1), to = facts.sites.find(x => x !== from);
      const reply = { suggestions: [
        { text: `  Move 1 laptop   from ${from.site} to ${to.site}. `, from_site: from.site, to_site: to.site, count: 1 },
        { text: 'Move stock to a site that does not exist.', from_site: 'Atlantis', to_site: to.site, count: 1 },
        { text: 'Move more laptops than are idle.', from_site: from.site, to_site: to.site, count: from.usable_idle_laptops + 1 },
        { text: 'Review the idle desktops.', from_site: '', to_site: '', count: 0 }] };
      return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply) }], usage: { input_tokens: 600, output_tokens: 90 } };
    }
    const reply = { reasons: [...facts.laptops.map(l => ({ asset_id: l.asset_id, reason: `  Rank ${l.rank}:   ${l.model}, ${l.days_in_stock} days in stock. ` })),
      { asset_id: 987654321, reason: 'A laptop that was never offered.' }] };
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply) }], usage: { input_tokens: 800, output_tokens: 120 } };
  };
  const stream = body => ({ finalMessage: () => respond(body) });
  return { calls, state, client: { messages: { stream }, beta: { messages: { stream } } } };
}

// Everything is named AIJ… / aij-…@hams.test.
async function cleanup(db, settings) {
  const assets = `SELECT id FROM assets WHERE asset_tag LIKE 'AIJ-%'`;
  const users = `SELECT id FROM users WHERE email LIKE 'aij-%@hams.test' OR employee_id LIKE 'AIJ%'`;
  await db.run(`DELETE FROM ai_usage_log WHERE user_id IN (${users})`);
  await db.run(`DELETE FROM settings WHERE group_key = 'ai' AND setting_key IN ('feature_joinee', 'idle_days')`);
  await db.run(`DELETE FROM new_joinees WHERE employee_id LIKE 'AIJ%'`);
  await db.run(`DELETE FROM stock_movements WHERE module_key = 'assets' AND item_id IN (${assets})`);
  await db.run(`DELETE FROM assignments WHERE asset_id IN (${assets})`);
  await db.run(`DELETE FROM assets WHERE asset_tag LIKE 'AIJ-%'`);
  // The laptops saved from the test invoice (their tags are generated).
  const fromInvoice = `SELECT id FROM assets WHERE custom_fields_data->>'Invoice No.' LIKE 'AIJ-%'`;
  await db.run(`DELETE FROM stock_movements WHERE module_key = 'assets' AND item_id IN (${fromInvoice})`);
  await db.run(`DELETE FROM assets WHERE id IN (${fromInvoice})`);
  await db.run(`DELETE FROM procurement_records WHERE invoice_number LIKE 'AIJ-%'`);   // its invoice_details row goes with it
  await db.run(`DELETE FROM ai_doc_extractions WHERE created_by IN (${users})`);
  await db.run(`DELETE FROM asset_models WHERE name LIKE '%AIJ%' AND NOT EXISTS (SELECT 1 FROM assets WHERE asset_model_id = asset_models.id)`);
  await db.run(`DELETE FROM suppliers WHERE name = 'AIJ Vendor' AND NOT EXISTS (SELECT 1 FROM assets WHERE supplier_id = suppliers.id)`);
  await db.run(`DELETE FROM user_roles WHERE user_id IN (${users})`);
  await db.run(`DELETE FROM users WHERE email LIKE 'aij-%@hams.test' OR employee_id LIKE 'AIJ%'`);
  await db.run(`DELETE FROM locations WHERE name LIKE 'AIJ %'`);
  await settings.loadSettings();
  rec.idle.reset();
}

let seq = 0;
// A free laptop in a site's stock, put there `stocked` days ago (Machine Name "<code> IT Stock ON dd/mm/yyyy").
async function laptop(db, o = {}) {
  seq += 1;
  const code = { Powai: 'L&T', Bangalore: 'BL' }[o.site || 'Powai'];
  const cat = (await db.get(`SELECT id FROM asset_categories WHERE name = 'Laptop'`)).id;
  const label = (await db.get(`SELECT id FROM status_labels WHERE name = 'In Stock'`)).id;
  const tag = `AIJ-${String(Date.now()).slice(-6)}-${seq}`;
  return db.get(`INSERT INTO assets (asset_tag, label_token, name, serial_number, model_number, category_id, status, status_label_id,
      purchase_date, warranty_expiry, purchase_cost, location_id, custom_fields_data)
    VALUES ($1::text, md5($1::text), $2, $3, $2, $4, 'available', $5, $6, $7, 85000, $8, $9) RETURNING *`,
  [tag, o.model || 'ThinkPad T14 Gen 3', `SNAIJ${seq}${String(Date.now()).slice(-5)}`, cat, label, iso(-365), iso(2 * 365), o.location_id || null,
    JSON.stringify({ 'Machine Name': `${code} IT Stock ON ${ddmmyyyy(-(o.stocked || 40))}`, Processor: 'Intel Core i7-1265U', 'RAM Size (GB)': '16' })]);
}

// A new joinee as New Joinees imports one (a pending users row plus the joinee).
async function joinee(db, o) {
  seq += 1;
  const emp = `AIJ${String(Date.now()).slice(-5)}${seq}`;
  const u = await db.get(`INSERT INTO users (uuid, employee_id, name, email, password, role, status, location_id)
    VALUES (md5($1)::uuid, $1, $2, $3, 'x', 'employee', 'pending', $4) RETURNING id`, [emp, `AIJ Joinee ${seq}`, `aij-joinee${seq}@hams.test`, o.location_id]);
  return db.get(`INSERT INTO new_joinees (user_id, employee_id, name, location_id, date_of_joining, designation, allocation_status, draft_laptop_asset_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
  [u.id, emp, `AIJ Joinee ${seq}`, o.location_id, iso(7), o.designation || 'Consultant', o.status || 'pending', o.draft || null]);
}

test('Recommended Assets and Idle Inventory on the test database', { concurrency: false }, async t => {
  const why = await env.unavailable();
  if (why) return t.skip(why);
  const db = require('../src/core/db');
  const settings = require('../src/services/settingsService');
  const claude = require('../src/ai/llm/claude');
  const fake = fakeClaude();
  claude._setClient(fake.client);
  await cleanup(db, settings);
  const one = async (sql, p) => (await db.get(sql + ' RETURNING id', p)).id;
  const loc = { powai: await one(`INSERT INTO locations (name, city) VALUES ('AIJ Powai', 'Mumbai')`), annex: await one(`INSERT INTO locations (name, city) VALUES ('AIJ Powai Annex', 'Mumbai')`) };
  const admin = await env.ensureUser({ email: EMAIL('admin'), name: 'AIJ admin', role: 'super_admin', password: PASSWORD });
  const employee = await env.ensureUser({ email: EMAIL('employee'), name: 'AIJ employee', role: 'employee', password: PASSWORD });
  // Powai stock. Expected order for a Consultant at AIJ Powai: OLD (oldest preferred), HERE (bought
  // for the joinee's office), NEW (same month, another office), then SUITS (older, but not a preferred model).
  const L = {
    NEW: await laptop(db, { stocked: 40, location_id: loc.annex }),
    OLD: await laptop(db, { stocked: 100, location_id: loc.annex }),
    SUITS: await laptop(db, { model: 'Latitude 5440', stocked: 300 }),
    HERE: await laptop(db, { stocked: 40, location_id: loc.powai }),
    TAKEN: await laptop(db, { stocked: 500 }),
    BLR: await laptop(db, { site: 'Bangalore', stocked: 200 })
  };
  const J = await joinee(db, { location_id: loc.powai });
  const J2 = await joinee(db, { location_id: loc.powai, designation: 'Engineer' });   // for the Claude-down check (its own cache entry)
  await joinee(db, { location_id: loc.powai, status: 'draft', draft: L.TAKEN.id });   // TAKEN is drafted for someone else
  const app = await env.startApp();
  t.after(async () => { claude._setClient(null); await app.close(); await cleanup(db, settings); });
  const login = async email => { const b = new env.Browser(app.base); await b.login(email, PASSWORD); return b; };
  const [A, E] = await Promise.all([login(admin.email), login(employee.email)]);
  const post = async (b, url, form = {}) => b.post(url, { _csrf: await b.csrf('/profile'), ...form });
  const ours = r => r.items.filter(i => i.asset_tag.startsWith('AIJ-'));
  const tagsOf = r => ours(r).map(i => Object.keys(L).find(k => L[k].id === i.id));
  const nj = id => db.get('SELECT allocation_status, draft_laptop_asset_id, version FROM new_joinees WHERE id = $1', [id]);

  await t.test('ranked: role fit, then the oldest stock, then the same office; laptops drafted for others and other sites left out', async () => {
    const r = await rec.recommend(J.id, { limit: 50 });
    assert.equal(r.joinee.site, 'Powai');
    assert.equal(r.joinee.rule, 'High-performance business laptop');
    assert.deepEqual(tagsOf(r), ['OLD', 'HERE', 'NEW', 'SUITS']);
    const [old, here, , suits] = ours(r);
    assert.ok(old.rank < here.rank && here.rank < suits.rank);
    assert.deepEqual([old.model, old.service_tag, old.purchase_date, old.in_stock_since, old.in_stock_from, old.days_in_stock],
      ['ThinkPad T14 Gen 3', L.OLD.serial_number, iso(-365), iso(-100), 'stock date in Machine Name', 100]);
    assert.match(old.warranty_text, /^2[34] months of warranty left$/);
    assert.equal(old.fit.label, 'Preferred model for Consultant');
    assert.equal(suits.fit.label, 'Suits a Consultant');
    assert.equal(here.same_location, true);
    assert.match(old.reason, /^Preferred model for Consultant · 100 days in stock · .+ · 2[34] months of warranty left$/);
    assert.match(here.reason, /bought for this office$/);
    assert.deepEqual(r.kit, { headphones: null, headphones_in_stock: 0, accessories: [] });
    assert.equal(r.ai.ready, true);
  });

  await t.test('only viewers see it, employees do not', async () => {
    const res = await A.get(`/new-joinees/${J.id}/recommendations?limit=50`);
    assert.equal(res.status, 200);
    assert.deepEqual(tagsOf(JSON.parse(res.text)), ['OLD', 'HERE', 'NEW', 'SUITS']);
    assert.equal(JSON.parse((await A.get(`/new-joinees/${J.id}/recommendations`)).text).items.length <= 5, true, 'five by default');
    assert.equal((await A.get('/new-joinees/999999999/recommendations')).status, 404);
    assert.notEqual((await E.get(`/new-joinees/${J.id}/recommendations`)).status, 200);
    // (The New Joinees page itself is checked last: opening it lets the existing agent draft laptops.)
  });

  await t.test('the AI writes one-line reasons from the facts only; they are cached and never saved', async () => {
    const before = await db.get('SELECT COUNT(*)::int AS n FROM ai_usage_log WHERE user_id = $1', [admin.id]);
    const top = (await rec.recommend(J.id)).items;
    const res = await post(A, `/new-joinees/${J.id}/recommendations/reasons`);
    assert.equal(res.status, 200);
    const out = JSON.parse(res.text);
    assert.equal(out.ready, true);
    assert.deepEqual(Object.keys(out.reasons).map(Number).sort(), top.map(i => i.id).sort(), 'only the laptops offered');
    assert.equal(out.reasons[top[0].id], `Rank 1: ${top[0].model}, ${top[0].days_in_stock} days in stock.`);
    assert.equal(fake.calls.length, 1);
    const sent = fake.calls[0].messages[0].content[0].text;
    for (const i of top) assert.ok(!sent.includes(i.asset_tag) && !(i.service_tag && sent.includes(i.service_tag)), 'no tags or serials sent');
    assert.equal(fake.calls[0].output_config.effort, 'low');
    const log = await db.query('SELECT feature, ok FROM ai_usage_log WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [admin.id]);
    assert.deepEqual(log, [{ feature: 'joinee', ok: true }]);
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM ai_usage_log WHERE user_id = $1', [admin.id])).n, before.n + 1);
    const again = await rec.aiReasons(J.id, admin);
    assert.equal(again.cached, true);
    assert.equal(fake.calls.length, 1, 'no second request');
    assert.deepEqual(await nj(J.id), { allocation_status: 'pending', draft_laptop_asset_id: null, version: J.version }, 'nothing saved');
  });

  await t.test('AI switched off or failing: the rule-based reasons and Assign still work', async () => {
    await settings.set('ai', 'feature_joinee', '0', admin.id);
    const r = await rec.recommend(J.id, { limit: 50 });
    assert.equal(r.ai.ready, false);
    assert.match(r.ai.reason, /Joinee Recommendations is switched off in Settings > AI/);
    assert.deepEqual(tagsOf(r), ['OLD', 'HERE', 'NEW', 'SUITS']);
    const off = JSON.parse((await post(A, `/new-joinees/${J.id}/recommendations/reasons`)).text);
    assert.deepEqual([off.ready, off.reasons], [false, {}]);
    assert.equal(fake.calls.length, 1, 'Claude not called');
    await settings.set('ai', 'feature_joinee', '1', admin.id);
    // Claude down: the request fails with a clear message (the panel then shows the rule-based reasons).
    fake.state.error = Object.assign(new Error('overloaded'), { status: 529 });
    const down = await post(A, `/new-joinees/${J2.id}/recommendations/reasons`);
    fake.state.error = null;
    assert.equal(down.status, 503);
    assert.match(JSON.parse(down.text).error, /overloaded/);
    const failed = await db.get('SELECT feature, ok FROM ai_usage_log WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [admin.id]);
    assert.deepEqual(failed, { feature: 'joinee', ok: false });
  });

  await t.test('Idle Inventory: in stock and unassigned for more than X days (X in Settings > AI)', async () => {
    const mine = d => d.oldest.filter(a => a.asset_tag.startsWith('AIJ-')).map(a => Object.keys(L).find(k => L[k].id === a.id));
    rec.idle.reset();
    let d = await rec.idle({ category: 'Laptop', limit: 100000 });
    assert.equal(d.days, 30, 'default');
    assert.deepEqual(mine(d), ['TAKEN', 'SUITS', 'BLR', 'OLD', 'NEW', 'HERE']);
    const taken = d.oldest.find(a => a.id === L.TAKEN.id);
    assert.deepEqual([taken.days, taken.site, taken.from, taken.category], [500, 'Powai', 'stock date in Machine Name', 'Laptop']);
    assert.ok(d.over_90 >= 4 && d.over_180 >= 3 && d.total >= 6 && d.in_stock >= d.total);
    assert.ok(d.by_site.some(s => s.name === 'Powai' && s.n >= 5));
    await settings.set('ai', 'idle_days', '200', admin.id);
    rec.idle.reset();
    d = await rec.idle({ category: 'Laptop', limit: 100000 });
    assert.equal(d.days, 200);
    assert.deepEqual(mine(d), ['TAKEN', 'SUITS']);
    await settings.set('ai', 'idle_days', '0', admin.id);
    assert.equal(await rec.idleDays(), 30, 'an invalid value falls back to 30');
    rec.idle.reset();
    const res = await A.get('/ai/idle-inventory.json?category=Laptop');
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.text).category, 'Laptop');
    assert.notEqual((await E.get('/ai/idle-inventory.json')).status, 200);
  });

  await t.test('redeployment suggestions: rules by default; the AI\'s only with real sites and counts; never saved', async () => {
    rec.idle.reset();
    const rules = JSON.parse((await A.get('/ai/idle-inventory/suggestions.json')).text);
    assert.equal(rules.source, 'rules');
    assert.ok(Array.isArray(rules.suggestions));
    const powai = rules.facts.sites.find(x => x.site === 'Powai');
    assert.ok(powai.idle_laptops >= 5 && powai.usable_idle_laptops >= 4 && powai.joinees_waiting >= 3, JSON.stringify(powai));
    const calls = fake.calls.length;
    const res = await post(A, '/ai/idle-inventory/suggestions');
    assert.equal(res.status, 200);
    const ai = JSON.parse(res.text);
    assert.equal(ai.source, 'ai');
    assert.deepEqual(ai.suggestions.map(x => x.kind), ['move', 'other'], 'unknown site and too many laptops dropped');
    assert.match(ai.suggestions[0].text, /^Move 1 laptop from \S+.* to \S+.*\.$/);
    assert.equal(fake.calls.length, calls + 1);
    assert.equal(JSON.parse((await post(A, '/ai/idle-inventory/suggestions')).text).cached, true);
    assert.equal(fake.calls.length, calls + 1, 'cached');
    assert.notEqual((await E.get('/ai/idle-inventory/suggestions.json')).status, 200);
    await settings.set('ai', 'feature_joinee', '0', admin.id);
    const off = JSON.parse((await post(A, '/ai/idle-inventory/suggestions')).text);
    assert.deepEqual([off.ready, off.source], [false, 'rules']);
    assert.equal(fake.calls.length, calls + 1, 'Claude not called');
    await settings.set('ai', 'feature_joinee', '1', admin.id);
  });

  await t.test('one-click Assign goes through the existing approval and its checks', async () => {
    const { version } = await nj(J.id);
    // An employee may not; a stale version, a laptop drafted for someone else or one from another site is refused.
    assert.equal((await post(E, `/new-joinees/${J.id}/recommendations/assign`, { asset_id: L.OLD.id, version })).status, 403);
    for (const [asset, v] of [[L.OLD.id, version + 7], [L.TAKEN.id, version], [L.BLR.id, version]]) {
      const r = await post(A, `/new-joinees/${J.id}/recommendations/assign`, { asset_id: asset, version: v, rank: 1 });
      assert.equal(r.status, 302);
      assert.match(r.location, /\/new-joinees$/);
      assert.equal((await nj(J.id)).allocation_status, 'pending', `asset ${asset} refused`);
    }
    for (const l of [L.OLD, L.TAKEN, L.BLR]) assert.equal((await db.get('SELECT assigned_to FROM assets WHERE id = $1', [l.id])).assigned_to, null);
    const ok = await post(A, `/new-joinees/${J.id}/recommendations/assign`, { asset_id: L.OLD.id, version: (await nj(J.id)).version, rank: 1 });
    assert.equal(ok.status, 302);
    assert.match((await A.get('/new-joinees')).text, /Recommended laptop allocated/);
    const after = await nj(J.id);
    assert.deepEqual([after.allocation_status, after.draft_laptop_asset_id], ['allocated', L.OLD.id]);
    assert.equal((await db.get('SELECT assigned_to FROM assets WHERE id = $1', [L.OLD.id])).assigned_to, J.user_id);
    const logged = await db.get(`SELECT description FROM activity_logs WHERE action = 'JOINEE_RECOMMENDATION_ASSIGNED' ORDER BY id DESC LIMIT 1`);
    assert.match(logged.description, new RegExp(`New joinee #${J.id}: recommended laptop #${L.OLD.id} \\(rank 1\\) assigned`));
    const done = await rec.recommend(J.id);
    assert.deepEqual([done.joinee.allocated, done.items.length], [true, 0]);
    rec.idle.reset();
    assert.ok(!(await rec.idle({ category: 'Laptop', limit: 100000 })).oldest.some(a => a.id === L.OLD.id), 'no longer idle');
  });

  await t.test('the New Joinees page has Recommend and Idle inventory; the AI Dashboard has Idle inventory', async () => {
    const page = await A.get('/new-joinees');
    assert.equal(page.status, 200);
    assert.match(page.text, /\$dispatch\('open-recommend', \{ id: \d+ \}\)/, 'Recommend on joinees awaiting approval');
    assert.match(page.text, /Recommended laptops/);
    assert.match(page.text, /idleWidget\(&#34;[^&]*\/ai\/idle-inventory\.json&#34;, &#34;Laptop&#34;, &#34;[0-9a-f]{64}&#34;\)/);
    assert.match(page.text, /Redeployment suggestions/);
    const overview = await A.get('/ai/overview');
    assert.equal(overview.status, 200);
    assert.match(overview.text, /idleWidget\(&#34;[^&]*\/ai\/idle-inventory\.json&#34;, null, &#34;[0-9a-f]{64}&#34;\)/);
  });

  await t.test('a laptop saved from an invoice into Powai stock is offered to a Powai joinee; one saved without a stock site is not', async () => {
    const invoices = require('../src/ai/automation/invoices');
    const save = async (no, stockSite, serial) => {
      const batch = await invoices.manual(admin);
      const { id } = await db.get('SELECT id FROM ai_doc_extractions WHERE batch_id = $1', [batch]);
      return invoices.saveInvoice(id, 0, { vendor: 'AIJ Vendor', invoice_number: no, invoice_date: iso(-3), currency: 'INR', location_id: loc.powai, stock_site: stockSite,
        laptops: [{ brand: 'Lenovo', model_name: 'ThinkPad T14 Gen 5 AIJ', quantity: 1, unit_cost: 90000, warranty_months: 36, processor: 'Intel Core i7-1365U', ram_gb: 16, serials: [serial] }] }, admin);
    };
    const inStock = await save('AIJ-INV-1', 'Powai', `AIJSNA${seq}${String(Date.now()).slice(-5)}`);
    const notYet = await save('AIJ-INV-2', '', `AIJSNB${seq}${String(Date.now()).slice(-5)}`);
    assert.equal(inStock.stock_site, 'Powai');
    assert.match(inStock.machine_name, /^TX-ITSTOCK ON \d{2}\/\d{2}\/\d{4}$/);
    const [a] = inStock.assets, [b] = notYet.assets;
    const row = await db.get(`SELECT custom_fields_data->>'Machine Name' AS machine, stock_site FROM assets WHERE id = $1`, [a.id]);
    assert.deepEqual(row, { machine: inStock.machine_name, stock_site: 'Powai' }, 'the Hardware filters read the same site');
    assert.equal((await db.get(`SELECT custom_fields_data->>'Machine Name' AS machine FROM assets WHERE id = $1`, [b.id])).machine, null);
    assert.equal(notYet.machine_name, null);
    const J3 = await joinee(db, { location_id: loc.powai });
    const r = await rec.recommend(J3.id, { limit: 50 });
    const offered = r.items.find(i => i.id === a.id);
    assert.ok(offered, 'the invoice laptop is offered');
    assert.deepEqual([offered.in_stock_from, offered.days_in_stock, offered.fit.tier, offered.same_location], ['stock date in Machine Name', 0, 0, true]);
    assert.ok(!r.items.some(i => i.id === b.id), 'not offered without a stock site');
    const logged = await db.get(`SELECT description FROM activity_logs WHERE action = 'AI_INVOICE_SAVED' AND description LIKE 'Invoice AIJ-INV-1 %' ORDER BY id DESC LIMIT 1`);
    assert.match(logged.description, /into Powai stock \(Machine Name "TX-ITSTOCK ON /);
  });
});
