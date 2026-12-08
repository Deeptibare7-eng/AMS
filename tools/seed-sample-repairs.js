// Sample data for Faulty & Repairs, to try the feature on a local copy of the database.
//
// Picks 18 real in-stock laptops at six sites and gives each a believable history over the past
// year: open faults (battery, screen, keyboard, software, other), laptops with a repair vendor,
// repaired ones with costs, ones back in stock, two scrapped, and one repaired three times (the AI
// advises scrapping it). It writes what the app writes when a condition changes (condition and its
// history, stock status, stock-ledger line, asset lifecycle entry, AI fault tag and repair-or-scrap
// advice), dated in the past, as the Administrator. It sends no email and no in-app notification.
//
// Usage:  node tools/seed-sample-repairs.js
// Runs once: it stops if any Faulty & Repairs history exists. All or nothing (one transaction).
// Undo: reload the database (tools/restore-database.ps1 -Force); lifecycle history is append-only.
const db = require('../src/core/db');
const repairs = require('../src/services/repairs');
const repo = require('../src/services/repairs/repo');
const lifecycle = require('../src/services/assetLifecycleService');
const ledger = require('../src/services/movementLedgerService');
const health = require('../src/ai/repairs/health');
const faults = require('../src/ai/repairs/faults');
const { advise } = require('../src/ai/repairs/advice');

const DAY = 864e5;
const L14 = 'Lenovo-Thinkpad-L14 GEN2 Type-20X1';
const PRO14 = 'Dell Pro 14 PC14250';
const L5410 = 'Latitude 5410';
const L5490 = 'Latitude 5490';
const DELL = 'Dell ProSupport';
const LENOVO = city => `Lenovo Service Centre, ${city}`;

// Each story: one laptop (site, model, in warranty or not) and its condition changes, oldest first:
// [days ago, new condition, remarks, extra]. extra: { cost, vendor, category (a person's tag) }.
const STORIES = [
  // Faulty now, waiting for a decision
  { site: 'Bangalore', model: L14, steps: [[3, 'faulty', 'Battery drains within an hour and shuts down at 30 percent']] },
  { site: 'Bangalore', model: L14, steps: [[6, 'faulty', 'Screen flickering with vertical lines on the display']] },
  { site: 'Powai', model: PRO14, warranty: true, steps: [[2, 'faulty', 'Some keys stuck and the space bar is not working']] },
  { site: 'Mindspace', model: L5490, steps: [[1, 'faulty', 'Laptop not powering on, motherboard suspected', { category: 'other' }]] },
  { site: 'Chennai', model: L14, steps: [[4, 'faulty', 'Blue screen after the latest Windows update, stuck in a boot loop']] },
  // Repaired three times in a year and faulty again: the AI advises scrapping it
  { site: 'Hyderabad', model: L5410, steps: [
    [330, 'faulty', 'Battery not charging, charging light not on'],
    [327, 'under_repair', 'Sent to Dell for a battery replacement', { vendor: DELL }],
    [316, 'repaired', 'Battery replaced', { vendor: DELL, cost: 5900 }],
    [314, 'available', 'Checked by IT, back in stock'],
    [190, 'faulty', 'Keyboard keys repeating and the trackpad jumping'],
    [188, 'under_repair', 'Keyboard replacement booked', { vendor: DELL }],
    [176, 'repaired', 'Keyboard and trackpad replaced', { vendor: DELL, cost: 3800 }],
    [175, 'available', 'Checked by IT, back in stock'],
    [70, 'faulty', 'Battery drains fast again and is swelling near the trackpad'],
    [68, 'under_repair', 'Swollen battery: sent for urgent replacement', { vendor: DELL }],
    [57, 'repaired', 'Battery replaced again', { vendor: DELL, cost: 6400 }],
    [56, 'available', 'Checked by IT, back in stock'],
    [5, 'faulty', 'Battery not holding charge again, dies when unplugged']] },
  // With a repair vendor
  { site: 'Powai', model: L14, steps: [
    [20, 'faulty', 'Cracked screen after a fall'],
    [17, 'under_repair', 'Sent to Lenovo for a screen replacement', { vendor: LENOVO('Powai') }]] },
  { site: 'Pune Qubix', model: L5410, steps: [
    [12, 'faulty', 'Trackpad not responding and several keys dead'],
    [10, 'under_repair', 'Picked up by Dell engineer', { vendor: DELL }]] },
  { site: 'Bangalore', model: L14, steps: [
    [9, 'faulty', 'Battery swollen, bottom panel bulging'],
    [8, 'under_repair', 'Swollen battery: sent for urgent replacement', { vendor: LENOVO('Bangalore') }]] },
  { site: 'Mindspace', model: PRO14, warranty: true, steps: [
    [7, 'faulty', 'Hinge broken and the screen is loose'],
    [6, 'under_repair', 'Warranty claim raised with Dell', { vendor: DELL }]] },
  // Repaired, waiting to be checked and released to stock
  { site: 'Bangalore', model: L5410, steps: [
    [40, 'faulty', 'Battery backup very poor, lasts about 20 minutes'],
    [38, 'under_repair', 'Battery replacement booked', { vendor: DELL }],
    [25, 'repaired', 'Battery replaced, tested 4 hours on battery', { vendor: DELL, cost: 6500 }]] },
  { site: 'Chennai', model: L14, steps: [
    [30, 'faulty', 'Display dim and the backlight is not working'],
    [28, 'under_repair', 'Display panel ordered', { vendor: LENOVO('Chennai') }],
    [14, 'repaired', 'Display panel replaced', { vendor: LENOVO('Chennai'), cost: 11800 }]] },
  { site: 'Powai', model: L14, steps: [
    [22, 'faulty', 'Charging port loose, charges only when the cable is held at an angle'],
    [21, 'under_repair', 'Charging port repair', { vendor: LENOVO('Powai') }],
    [5, 'repaired', 'Charging port and battery replaced', { vendor: LENOVO('Powai'), cost: 5800 }]] },
  // Repaired earlier and back in stock
  { site: 'Pune Qubix', model: L14, steps: [
    [180, 'faulty', 'Battery not charging beyond 60 percent'],
    [178, 'under_repair', 'Battery replacement booked', { vendor: LENOVO('Pune') }],
    [165, 'repaired', 'Battery replaced', { vendor: LENOVO('Pune'), cost: 6200 }],
    [163, 'available', 'Tested and back in stock']] },
  { site: 'Hyderabad', model: L5410, steps: [
    [120, 'faulty', 'Water spilled on the keyboard, keys not working'],
    [118, 'under_repair', 'Keyboard replacement after liquid damage', { vendor: DELL }],
    [105, 'repaired', 'Keyboard replaced', { vendor: DELL, cost: 4200 }],
    [104, 'available', 'Tested and back in stock']] },
  { site: 'Chennai', model: PRO14, warranty: true, steps: [
    [10, 'faulty', 'Windows not booting, BitLocker recovery screen at every start'],
    [9, 'under_repair', 'Reimaging at the IT desk', { vendor: 'In-house IT' }],
    [8, 'repaired', 'Reimaged and all apps reinstalled', { vendor: 'In-house IT', cost: 0 }],
    [7, 'available', 'Back in stock']] },
  // Scrapped
  { site: 'Mindspace', model: L5490, steps: [
    [50, 'faulty', 'Motherboard failure, no power even on the charger', { category: 'other' }],
    [45, 'scrapped', 'Beyond economical repair: 7 years old and a new board costs more than it is worth']] },
  { site: 'Pune Qubix', model: L5490, steps: [
    [95, 'faulty', 'Cracked screen and a broken hinge'],
    [93, 'under_repair', 'Screen and hinge replacement', { vendor: DELL }],
    [80, 'repaired', 'Screen and hinge replaced', { vendor: DELL, cost: 12500 }],
    [79, 'available', 'Tested and back in stock'],
    [35, 'faulty', 'Overheating and shutting down, loud fan noise'],
    [30, 'scrapped', 'Scrapped on the AI advice: 7 years old and repaired before']] }
];

const LIFECYCLE_TITLES = { available: 'Back in stock (fit for anyone)', faulty: 'Marked faulty', under_repair: 'Sent for repair',
  repaired: 'Repaired', scrapped: 'Scrapped' };
const inr = n => `₹${Math.round(n).toLocaleString('en-IN')}`;
const median = xs => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// A working-hours time `days` ago (varied, the same on every run).
function at(days, i) {
  const d = new Date(Date.now() - days * DAY);
  d.setHours(9 + ((i * 3) % 8), (i * 17) % 60, 0, 0);
  return d;
}

async function pick(story, taken) {
  const row = await db.get(`SELECT a.id FROM assets a JOIN asset_categories c ON c.id = a.category_id
      LEFT JOIN asset_conditions ac ON ac.asset_id = a.id
     WHERE a.deleted_at IS NULL AND a.assigned_to IS NULL AND a.status = 'available' AND c.name ~* '^laptops?$'
       AND a.stock_site = $1 AND a.model_number = $2 AND ac.asset_id IS NULL AND NOT (a.id = ANY($3::int[]))
       AND a.id NOT IN (SELECT draft_laptop_asset_id FROM new_joinees WHERE draft_laptop_asset_id IS NOT NULL)
       AND ($4::boolean IS NOT TRUE OR a.warranty_expiry > CURRENT_DATE + 60)
     ORDER BY a.id LIMIT 1`, [story.site, story.model, taken, !!story.warranty]);
  if (!row) throw new Error(`No free ${story.model} in stock at ${story.site}${story.warranty ? ' in warranty' : ''}.`);
  return row.id;
}

async function main() {
  if (!(await repo.installed())) throw new Error('Faulty & Repairs is not installed: run npm run migrate first.');
  const existing = await db.get('SELECT COUNT(*)::int AS n FROM asset_condition_events');
  if (existing.n) throw new Error(`Faulty & Repairs already has ${existing.n} history entries: sample data not added (it runs once, on a fresh copy).`);
  const actor = await db.get(`SELECT id, name FROM users WHERE role = 'super_admin' AND deleted_at IS NULL ORDER BY id LIMIT 1`);
  if (!actor) throw new Error('No super admin user found to record the changes as.');

  const ids = [];
  for (const s of STORIES) ids.push(await pick(s, ids));
  const assets = new Map((await repairs.loadAssets('a.id = ANY($1::int[])', [ids])).map(a => [a.id, a]));
  const labels = new Map((await db.query('SELECT id, name FROM status_labels')).map(l => [l.name, l.id]));

  // Every change across all laptops, oldest first, so repair-cost medians only use earlier repairs.
  let n = 0;
  const changes = STORIES.flatMap((s, k) => s.steps.map(([days, to, remarks, extra = {}]) => ({ asset: assets.get(ids[k]), when: at(days, n++), to, remarks, extra })))
    .sort((x, y) => x.when - y.when);
  const state = new Map(ids.map(id => [id, { status: 'available', category: null, faults: 0, repairs: 0, faultDates: [], lastFault: null, lastRepair: null, advice: null, since: null }]));
  const costs = [];   // { cat, cost } of repairs so far

  await db.tx(async t => {
    for (const c of changes) {
      const a = c.asset, st = state.get(a.id), from = st.status, to = c.to, S = repairs.STATUSES[to];
      if (!repairs.TRANSITIONS[from].includes(to)) throw new Error(`${a.asset_tag}: ${from} can't go to ${to}.`);
      let tag = null, tagSource = null;
      if (to === 'faulty' || (to === 'under_repair' && !st.category)) {
        if (c.extra.category) { st.category = c.extra.category; tagSource = 'user'; } else {
          tag = await repairs.tagRemarks(c.remarks);
          st.category = tag.category;
          tagSource = 'ai';
        }
      }
      let advice = null;
      if (to === 'faulty') {
        // What the app advises at that moment: health and age then, repairs so far, repair costs so far.
        const ymd = d => d.toISOString().slice(0, 10);
        const h = health.score({ purchase_date: a.purchase_date, warranty: a.warranty, repairs: st.repairs,
          faults12: st.faultDates.filter(d => c.when - d <= 365 * DAY).length, last_fault_at: st.lastFault && ymd(st.lastFault) }, c.when);
        const byCat = {};
        for (const r of costs) (byCat[r.cat] = byCat[r.cat] || []).push(r.cost);
        const medians = Object.fromEntries(Object.entries(byCat).filter(([, v]) => v.length >= 3).map(([k, v]) => [k, median(v)]));
        const years = a.purchase_date ? Math.max(0, (c.when - Date.parse(a.purchase_date)) / (365.25 * DAY)) : null;
        const left = a.warranty ? (Date.parse(a.warranty) - c.when) / (30.44 * DAY) : 0;
        advice = advise({ category: st.category, years, warrantyLeftMonths: left, repairs: st.repairs, health: h, purchaseCost: a.purchase_cost }, medians);
      }
      const cost = to === 'repaired' && c.extra.cost != null ? c.extra.cost : null;
      const vendor = ['under_repair', 'repaired'].includes(to) ? c.extra.vendor || null : null;
      const faultCat = ['faulty', 'under_repair'].includes(to) ? st.category : null;

      await t.run(`INSERT INTO asset_condition_events (asset_id, from_status, to_status, remarks, fault_category, tag_source, tag_confidence, site, location_id,
          repair_cost, vendor, advice, source, updated_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, 'manual', $13, $14)`,
      [a.id, from, to, c.remarks, faultCat, tagSource, tag ? tag.confidence : null, a.site, a.location_id, cost, vendor,
        advice ? JSON.stringify(advice) : null, actor.id, c.when]);
      await lifecycle.record({ asset_id: a.id, event_type: `condition_${to}`, title: LIFECYCLE_TITLES[to], occurred_at: c.when, actor,
        detail: [faultCat && `${faults.CATEGORIES[faultCat]} fault`, c.remarks, vendor && `vendor ${vendor}`, cost != null && `cost ${inr(cost)}`,
          advice && `AI advice: ${advice.label}`, a.site].filter(Boolean).join(' · ') }, t);
      await ledger.record({ module_key: 'assets', item_id: a.id, movement_type: S.movement, direction: S.direction, quantity: 1,
        to_location_id: a.location_id, effective_status: S.assetStatus, reason: `Condition: ${S.label}${faultCat ? ` (${faults.CATEGORIES[faultCat]})` : ''}`,
        reference: 'Faulty & Repairs', notes: c.remarks, created_by: actor.id, occurred_at: c.when }, t);

      Object.assign(st, { status: to, since: c.when, advice });
      if (to === 'faulty') { st.faults++; st.faultDates.push(c.when); st.lastFault = c.when; }
      if (to === 'repaired') { st.repairs++; st.lastRepair = c.when; if (cost > 0 && st.category) costs.push({ cat: st.category, cost }); }
    }

    for (const [id, st] of state) {
      await t.run(`INSERT INTO asset_conditions (asset_id, status, since, fault_category, faults, repairs, last_fault_at, last_repair_at, advice, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $3)`,
      [id, st.status, st.since, st.category, st.faults, st.repairs, st.lastFault, st.lastRepair, st.advice ? JSON.stringify(st.advice) : null]);
      const S = repairs.STATUSES[st.status];
      await t.run('UPDATE assets SET status = $1, status_label_id = COALESCE($2, status_label_id), updated_at = CURRENT_TIMESTAMP WHERE id = $3',
        [S.assetStatus, labels.get(S.stockLabel) || null, id]);
    }
    await t.run('INSERT INTO activity_logs (user_id, action, description) VALUES ($1, $2, $3)',
      [actor.id, 'SAMPLE_DATA', `Faulty & Repairs sample data added: ${ids.length} laptops, ${changes.length} condition changes (tools/seed-sample-repairs.js)`]);
  });

  console.log(`Added ${changes.length} condition changes on ${ids.length} laptops:\n`);
  const rows = ids.map(id => { const a = assets.get(id), st = state.get(id); return { tag: a.asset_tag, site: a.site, model: a.model_number,
    now: repairs.STATUSES[st.status].label, fault: st.category ? faults.CATEGORIES[st.category] : '', faults: st.faults, repairs: st.repairs,
    advice: st.advice ? st.advice.label : '' }; });
  console.table(rows);
  const count = s => rows.filter(r => r.now === s).length;
  console.log(`Faulty ${count('Faulty')} · Under Repair ${count('Under Repair')} · Repaired ${count('Repaired')} · Scrapped ${count('Scrapped')} · back in stock ${count('Available')}`);
}

main().then(() => db.pool.end()).catch(async err => { console.error(err.message); await db.pool.end().catch(() => {}); process.exit(1); });
