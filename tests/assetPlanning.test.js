// Unit tests for Predictive Asset Planning (node:test, no DB required).
// computePlan() is pure: the fixtures below stand in for what loadInventory() reads from the
// register, so shortage / transfer / purchase / overstock paths can be checked exactly.
const { test, describe } = require('node:test');
const assert = require('node:assert');

const P = require('../src/services/assetPlanningService');

const TODAY = new Date(Date.UTC(2026, 9, 26)); // 26 Oct 2026

// n usable laptops at a stock site (standard unless premium).
function laptops(site, n, { premium = false, grade = 'good', startId = 1 } = {}) {
  return Array.from({ length: n }, (_, i) => ({ id: startId + i, category: 'Laptop', premium, site, usable: true, reason: null, grade }));
}
// Holders: n employees at a site, `withLaptop` of them holding a laptop (the rest a desktop).
function holders(site, n, withLaptop, startUser = 1) {
  return Array.from({ length: n }, (_, i) => ({ user_id: startUser + i, category: i < withLaptop ? 'Laptop' : 'Desktop', site }));
}
function inv({ units = [], hold = [], prices = [], drafts = [] } = {}) {
  return { units, holders: hold, prices, pricesAll: prices, draftIds: new Set(drafts), lastImportAt: null };
}
function cfg(over = {}) {
  return P.normalizeConfig({
    ...P.DEFAULT_CONFIG,
    cities: { Mumbai: ['Powai', 'Mindspace'], Pune: ['Pune EON', 'Pune Qubix'], Bangalore: ['Bangalore'] },
    asset_types: { Laptop: { enabled: true, mode: 'fixed', per_joiner: 1 } },
    safety_stock_pct: 0, min_city_sample: 10,
    ...over
  });
}
const fc = (rows) => P.validateForecastRows(rows, TODAY);
const LAPTOP_PRICE = [{ category: 'Laptop', premium: false, n: 50, median: 70000 }, { category: 'Laptop', premium: true, n: 10, median: 150000 }];

describe('parseMonth', () => {
  test('bare month names resolve to the next occurrence', () => {
    assert.strictEqual(P.parseMonth('Nov', TODAY), '2026-11');
    assert.strictEqual(P.parseMonth('Dec', TODAY), '2026-12');
    assert.strictEqual(P.parseMonth('Jan', TODAY), '2027-01');
    assert.strictEqual(P.parseMonth('October', TODAY), '2026-10'); // current month counts
  });
  test('explicit formats', () => {
    assert.strictEqual(P.parseMonth('2027-02', TODAY), '2027-02');
    assert.strictEqual(P.parseMonth('2027-02-01', TODAY), '2027-02');
    assert.strictEqual(P.parseMonth('Mar 2027', TODAY), '2027-03');
    assert.strictEqual(P.parseMonth('Mar-27', TODAY), '2027-03');
    assert.strictEqual(P.parseMonth('04/2027', TODAY), '2027-04');
    assert.strictEqual(P.parseMonth('Smarch', TODAY), null);
    assert.strictEqual(P.parseMonth('', TODAY), null);
  });
});

describe('normalizeConfig', () => {
  test('desktops are never planned, even when a saved configuration lists them', () => {
    const c = P.normalizeConfig({ asset_types: { Laptop: { enabled: true }, Desktop: { enabled: true, mode: 'fixed', per_joiner: 1 }, desktop: { enabled: true } } });
    assert.deepStrictEqual(Object.keys(c.asset_types), ['Laptop']);
    assert.ok(!('Desktop' in P.normalizeConfig(P.DEFAULT_CONFIG).asset_types));
  });
});

describe('validateForecastRows', () => {
  test('merges duplicates, canonicalizes designations and rejects bad rows', () => {
    const rows = fc([
      { month: 'Nov', city: 'Pune', headcount: '40' },
      { month: '2026-11', city: 'pune ', headcount: 3 },
      { month: 'Nov', city: 'Pune', designation: 'sr director', headcount: 1 }
    ]);
    assert.deepStrictEqual(rows.map(r => [r.month, r.headcount, r.designation]), [['2026-11', 43, ''], ['2026-11', 1, 'Senior Director']]);
    assert.throws(() => fc([{ month: 'Nov', city: 'Pune', headcount: 'many' }]), /not a whole number/);
    assert.throws(() => fc([{ month: 'Someday', city: 'Pune', headcount: 1 }]), /not recognized/);
    assert.throws(() => fc([{ month: 'Nov', city: '', headcount: 1 }]), /location is empty/);
  });
});

describe('computePlan', () => {
  test('stock at the city covers demand: no purchase, saving = avoided spend', () => {
    const plan = P.computePlan({ cfg: cfg(), forecast: fc([{ month: 'Nov', city: 'Mumbai', headcount: 10 }]),
      inv: inv({ units: laptops('Powai', 6).concat(laptops('Mindspace', 6, { startId: 100 })), prices: LAPTOP_PRICE }), today: TODAY });
    const p = plan.positions.find(x => x.city === 'Mumbai' && x.segment === 'standard');
    assert.strictEqual(p.available, 12);            // both Mumbai sites pooled
    assert.strictEqual(p.demand, 10);
    assert.strictEqual(plan.purchases.length, 0);
    assert.strictEqual(plan.summary.savings, 10 * 70000);
    assert.strictEqual(plan.insights[0].id, 'total');
  });

  test('shortage is covered by a transfer from a surplus city before buying', () => {
    const plan = P.computePlan({ cfg: cfg(),
      forecast: fc([{ month: 'Nov', city: 'Pune', headcount: 10 }, { month: 'Nov', city: 'Bangalore', headcount: 2 }]),
      inv: inv({ units: laptops('Pune EON', 4).concat(laptops('Bangalore', 20, { startId: 100 })), prices: LAPTOP_PRICE }), today: TODAY });
    assert.strictEqual(plan.transfers.length, 1);
    const t = plan.transfers[0];
    assert.deepStrictEqual([t.from_city, t.to_city, t.qty, t.from_site], ['Bangalore', 'Pune', 6, 'Bangalore']);
    assert.strictEqual(plan.purchases.length, 0);
    const blr = plan.positions.find(x => x.city === 'Bangalore' && x.segment === 'standard');
    assert.strictEqual(blr.transfer_out, 6);
    assert.ok(blr.available - blr.transfer_out >= blr.demand, 'donor keeps enough for its own demand');
  });

  test('what transfers cannot cover is purchased, with order-by = need month - lead time', () => {
    const plan = P.computePlan({ cfg: cfg({ lead_time_days: 30 }),
      forecast: fc([{ month: 'Nov', city: 'Pune', headcount: 2 }, { month: 'Dec', city: 'Pune', headcount: 10 }]),
      inv: inv({ units: laptops('Pune Qubix', 5), prices: LAPTOP_PRICE }), today: TODAY });
    assert.strictEqual(plan.purchases.length, 1);
    const b = plan.purchases[0];
    assert.strictEqual(b.qty, 7);
    assert.strictEqual(b.need_month, '2026-12');        // Nov is covered, stock runs out in Dec
    assert.strictEqual(b.order_by, '2026-11-01');
    assert.strictEqual(b.urgent, false);
    assert.strictEqual(b.cost, 7 * 70000);
    const p = plan.positions.find(x => x.city === 'Pune' && x.segment === 'standard');
    assert.deepStrictEqual(p.monthly.map(m => m.short), [0, 7]);
  });

  test('a shortage in the first month is urgent once inside the lead time', () => {
    const plan = P.computePlan({ cfg: cfg({ lead_time_days: 30 }), forecast: fc([{ month: 'Nov', city: 'Pune', headcount: 3 }]),
      inv: inv({ prices: LAPTOP_PRICE }), today: TODAY });
    assert.strictEqual(plan.purchases[0].urgent, true);
    assert.ok(plan.insights.some(i => i.id === 'urgent'));
    assert.ok(plan.insights.some(i => i.category === 'understock'));
  });

  test('safety stock is added on top of demand', () => {
    const plan = P.computePlan({ cfg: cfg({ safety_stock_pct: 10 }), forecast: fc([{ month: 'Nov', city: 'Pune', headcount: 20 }]),
      inv: inv({ units: laptops('Pune EON', 20), prices: LAPTOP_PRICE }), today: TODAY });
    const p = plan.positions.find(x => x.city === 'Pune' && x.segment === 'standard');
    assert.strictEqual(p.buffer, 2);
    assert.strictEqual(p.status, 'below_buffer');
    assert.strictEqual(plan.purchases[0].qty, 2);
    assert.strictEqual(plan.purchases[0].shortage_units, 0);
    assert.strictEqual(plan.purchases[0].buffer_units, 2);
  });

  test('premium designations draw on premium stock only; standard joiners do not take MacBooks', () => {
    const plan = P.computePlan({ cfg: cfg(),
      forecast: fc([{ month: 'Nov', city: 'Mumbai', designation: 'AVP', headcount: 2 }, { month: 'Nov', city: 'Mumbai', headcount: 3 }]),
      inv: inv({ units: laptops('Powai', 1, { premium: true }).concat(laptops('Powai', 1, { startId: 50 })), prices: LAPTOP_PRICE }), today: TODAY });
    const prem = plan.purchases.find(b => b.item === 'Laptop|premium');
    const std = plan.purchases.find(b => b.item === 'Laptop|standard');
    assert.strictEqual(prem.qty, 1);
    assert.strictEqual(prem.unit_price, 150000);
    assert.strictEqual(std.qty, 2);
  });

  test('historical mode learns assets-per-joiner from holders, falling back to the org rate', () => {
    const c = cfg({ asset_types: { Laptop: { enabled: true, mode: 'historical' } } });
    const hold = holders('Pune EON', 20, 10).concat(holders('Bangalore', 4, 4, 100)); // Pune 50%, Bangalore too few holders
    const plan = P.computePlan({ cfg: c, forecast: fc([{ month: 'Nov', city: 'Pune', headcount: 10 }, { month: 'Nov', city: 'Bangalore', headcount: 10 }]),
      inv: inv({ hold, prices: LAPTOP_PRICE }), today: TODAY });
    const pune = plan.rates.find(r => r.city === 'Pune'), blr = plan.rates.find(r => r.city === 'Bangalore');
    assert.strictEqual(pune.rate, 0.5);
    assert.match(pune.source, /Pune/);
    assert.strictEqual(blr.rate, Math.round((14 / 24) * 1000) / 1000);
    assert.match(blr.source, /organisation/);
    assert.strictEqual(plan.positions.find(x => x.city === 'Pune' && x.segment === 'standard').demand, 5);
  });

  test('overstock, idle stock and drafted laptops', () => {
    const plan = P.computePlan({ cfg: cfg({ overstock_months: 6 }), forecast: fc([{ month: 'Nov', city: 'Bangalore', headcount: 1 }]),
      inv: inv({ units: laptops('Bangalore', 30).concat(laptops('Powai', 5, { startId: 100 })), drafts: [1, 2], prices: LAPTOP_PRICE }), today: TODAY });
    const blr = plan.positions.find(x => x.city === 'Bangalore' && x.segment === 'standard');
    assert.strictEqual(blr.available, 28);                 // two drafted laptops are spoken for
    assert.strictEqual(plan.summary.reserved_for_drafts, 2);
    assert.strictEqual(blr.status, 'overstock');
    assert.strictEqual(plan.positions.find(x => x.city === 'Mumbai').status, 'idle');
    assert.ok(plan.insights.some(i => i.id.startsWith('over-')));
    assert.ok(plan.insights.some(i => i.id.startsWith('idle-')));
  });

  test('only the next horizon months are planned; unmapped cities are flagged', () => {
    const plan = P.computePlan({ cfg: cfg({ horizon_months: 2 }),
      forecast: fc([{ month: '2026-09', city: 'Pune', headcount: 9 }, { month: 'Nov', city: 'Pune', headcount: 1 },
        { month: 'Dec', city: 'Kolkata', headcount: 1 }, { month: 'Jan', city: 'Pune', headcount: 1 }]),
      inv: inv({ prices: LAPTOP_PRICE }), today: TODAY });
    assert.deepStrictEqual(plan.months.map(m => m.key), ['2026-11', '2026-12']);
    assert.strictEqual(plan.past_forecast_rows, 1);
    assert.strictEqual(plan.later_forecast_rows, 1);
    assert.ok(plan.insights.some(i => i.id === 'unmapped' && /Kolkata/.test(i.title)));
  });

  test('every insight explains itself and tags its figures', () => {
    const plan = P.computePlan({ cfg: cfg(), forecast: fc([{ month: 'Nov', city: 'Pune', headcount: 10 }]),
      inv: inv({ units: laptops('Bangalore', 30), prices: LAPTOP_PRICE }), today: TODAY });
    for (const i of plan.insights) {
      assert.ok(i.why.length, `insight ${i.id} has a reason`);
      for (const f of i.facts) assert.ok(['actual', 'input', 'predicted', 'assumption'].includes(f.kind), `${i.id}: ${f.label} tagged`);
    }
  });
});

describe('parseForecastFile', () => {
  test('reads the e-mailed layout (Joining in | Mumbai | Pune ...)', async () => {
    const csv = 'Joining in,Mumbai,Pune,Bangalore,Hyderabad,Gurugram,Chennai\nNov,16,43,26,6,3,26\nDec,13,36,22,5,2,22\nJan,13,36,22,5,2,22\n';
    const r = await P.parseForecastFile(Buffer.from(csv), 'joiners.csv', TODAY);
    assert.strictEqual(r.joiners, 320);
    assert.strictEqual(r.rows.length, 18);
    assert.deepStrictEqual(r.rows.find(x => x.city === 'Pune' && x.month === '2026-11'), { month: '2026-11', city: 'Pune', designation: '', headcount: 43 });
    assert.ok(r.rows.some(x => x.month === '2027-01'));
  });
  test('reads the long layout with designations', async () => {
    const csv = 'Month,Location,Designation,Joiners\n2026-11,Pune,Engineer,10\n2026-11,Pune,AVP,1\n';
    const r = await P.parseForecastFile(Buffer.from(csv), 'joiners.csv', TODAY);
    assert.deepStrictEqual(r.rows.map(x => [x.designation, x.headcount]), [['Engineer', 10], ['AVP', 1]]);
  });
});

describe('quarters', () => {
  test('calendar and April-March quarters', () => {
    assert.deepStrictEqual(P.quarterMonths('2027-Q1'), ['2027-01', '2027-02', '2027-03']);
    assert.strictEqual(P.quarterOfMonth('2026-11'), '2026-Q4');
    assert.deepStrictEqual(P.quarterMonths('2026-Q3', 4), ['2026-10', '2026-11', '2026-12']);
    assert.strictEqual(P.quarterOfMonth('2027-01', 4), '2026-Q4');
    assert.strictEqual(P.quarterLabel('2026-Q4', 4), 'Q4 FY 2026-27 (Jan–Mar 2027)');
    assert.strictEqual(P.quarterMonths('2026-Q5'), null);
  });
  const forecast = () => fc([{ month: 'Nov', city: 'Pune', headcount: 4 }, { month: 'Dec', city: 'Pune', headcount: 3 }, { month: 'Jan', city: 'Pune', headcount: 5 }]);
  test('a quarter plans only its own months', () => {
    const plan = P.computePlan({ cfg: cfg(), forecast: forecast(), inv: inv({ units: laptops('Pune EON', 20) }), today: TODAY, quarter: '2026-Q4' });
    assert.deepStrictEqual(plan.months.map(m => m.key), ['2026-11', '2026-12']);
    assert.strictEqual(plan.summary.joiners, 7);
    assert.strictEqual(plan.period.type, 'quarter');
    assert.deepStrictEqual(plan.prior_months, []);
  });
  test('a later quarter starts with the stock left after the earlier joiners', () => {
    const plan = P.computePlan({ cfg: cfg(), forecast: forecast(), inv: inv({ units: laptops('Pune EON', 10), prices: LAPTOP_PRICE }), today: TODAY, quarter: '2027-Q1' });
    assert.deepStrictEqual(plan.months.map(m => m.key), ['2027-01']);
    const p = plan.positions.find(x => x.city === 'Pune' && x.segment === 'standard');
    assert.strictEqual(p.stock_now, 10);
    assert.strictEqual(p.used_before, 7);
    assert.strictEqual(p.available, 3);
    assert.strictEqual(plan.purchases[0].qty, 2); // 5 January joiners, 3 laptops left
  });
  test('a quarter without forecast has no demand', () => {
    const plan = P.computePlan({ cfg: cfg(), forecast: forecast(), inv: inv({ units: laptops('Pune EON', 10) }), today: TODAY, quarter: '2027-Q2' });
    assert.strictEqual(plan.months.length, 0);
    assert.match(plan.insights[0].title, /No staffing forecast for Q2 2027/);
  });
});
