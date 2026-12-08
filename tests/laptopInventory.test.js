// Unit tests for the Laptop Inventory tab of Asset Planning (node:test, no DB required).
// buildInventory() and laptopPlan() are pure: rows below stand in for the register query.
const { test, describe } = require('node:test');
const assert = require('node:assert');

const LI = require('../src/services/laptopInventoryService');
const P = require('../src/services/assetPlanningService');

const TODAY = '2026-11-02';
const yearsAgo = y => new Date(Date.now() - y * 365.25 * 864e5);
const cfg = P.normalizeConfig({ ...P.DEFAULT_CONFIG, cities: { Mumbai: ['Powai', 'Mindspace'], Bangalore: ['Bangalore'] } });

// A laptop row as getLaptopInventory() reads it; defaults = new, 16 GB, in Bangalore stock, fit to issue.
function row(over = {}) {
  return { id: 1, assigned: false, brand: 'Dell', model: 'Latitude 5450', model_number: 'Latitude 5450', location_name: 'CT Bangalore SEZ',
    stock_site: 'Bangalore', machine: 'BL IT Stock 12/01/26', cpu: 'Intel Core i5-1345U', ram: '16', warranty: '2028-01-01',
    notes: null, purchase_date: yearsAgo(1), in_repair: false, ...over };
}
// Sum of units over groups matching a predicate on the decoded group.
function count(inv, pred = () => true) {
  const d = inv.dims;
  return inv.groups.filter(g => pred({ location: d.locations[g[0]].key, brand: d.brands[g[1]], model: d.models[g[2]].name, condition: d.conditions[g[3]],
    inStock: !!g[4], available: !!g[5], inWarranty: !!g[6], reason: g[7] >= 0 ? d.reasons[g[7]] : null })).reduce((s, g) => s + g[8], 0);
}

describe('conditionOf', () => {
  test('repair beats damage beats the age / RAM grade', () => {
    assert.strictEqual(LI.conditionOf(row()), 'Good');
    assert.strictEqual(LI.conditionOf(row({ purchase_date: yearsAgo(5) })), 'Average');
    assert.strictEqual(LI.conditionOf(row({ ram: '8', purchase_date: yearsAgo(2) })), 'Average');
    assert.strictEqual(LI.conditionOf(row({ purchase_date: yearsAgo(8) })), 'Poor');
    assert.strictEqual(LI.conditionOf(row({ ram: '4' })), 'Poor');
    assert.strictEqual(LI.conditionOf(row({ notes: 'Screen broken' })), 'Damaged');
    assert.strictEqual(LI.conditionOf(row({ notes: '3 Years Accidental Damage Warranty' })), 'Good'); // a warranty, not damage
    assert.strictEqual(LI.conditionOf(row({ notes: 'This MacBook has been given for repair' })), 'Under Repair');
    assert.strictEqual(LI.conditionOf(row({ notes: 'not working', in_repair: true })), 'Under Repair');
  });
  test('client / project reservations do not make a laptop damaged', () => {
    assert.strictEqual(LI.conditionOf(row({ machine: 'Kyruus BL IT Stock' })), 'Good');
  });
});

describe('buildInventory', () => {
  const rows = [
    row({ id: 1 }),                                                                         // Bangalore stock, available
    row({ id: 2, warranty: '2025-01-01' }),                                                 // out of warranty -> not available
    row({ id: 3, machine: 'MS-ITSTOCK ON 05/09/2024', stock_site: 'Mindspace', location_name: 'CT Bangalore SEZ' }), // stock site wins
    row({ id: 4, assigned: true, machine: 'CT-LT-0042', stock_site: '_none', location_name: 'CT Powai', brand: 'Lenovo', model: 'ThinkPad L14' }),
    row({ id: 5, assigned: true, machine: 'CT-LT-0043', stock_site: '_none', location_name: 'CT USA', purchase_date: yearsAgo(9) }),
    row({ id: 6 }),                                                                         // drafted for a joinee
    row({ id: 7, brand: null, model: null, stock_site: '_returned', machine: 'Returned to client', location_name: null })
  ];
  const inv = LI.buildInventory(rows, { cfg, draftIds: new Set([6]), today: TODAY });

  test('assigned / in stock / available', () => {
    assert.strictEqual(count(inv), 7);
    assert.strictEqual(count(inv, g => !g.inStock), 2);
    assert.strictEqual(count(inv, g => g.inStock), 5);
    assert.strictEqual(count(inv, g => g.available), 2);   // ids 1 and 3
  });
  test('locations: stock site for stock, Asset Location for allocated, grouped into planning cities', () => {
    assert.strictEqual(count(inv, g => g.location === 'Bangalore'), 3);  // 1, 2, 6
    assert.strictEqual(count(inv, g => g.location === 'Mumbai'), 2);     // 3 (Mindspace stock), 4 (CT Powai)
    assert.strictEqual(count(inv, g => g.location === 'USA'), 1);        // not a planning city: keeps the site name
    assert.strictEqual(count(inv, g => g.location === 'Not recorded'), 1);
    assert.deepStrictEqual(inv.dims.locations.find(l => l.key === 'Mumbai').sites, ['Powai', 'Mindspace']);
    assert.strictEqual(inv.dims.locations.find(l => l.key === 'USA').planned, false);
  });
  test('reasons, brands, models and conditions', () => {
    assert.strictEqual(count(inv, g => g.reason === 'Out of warranty'), 1);
    assert.strictEqual(count(inv, g => g.reason === 'Drafted for a new joinee'), 1);
    assert.strictEqual(count(inv, g => g.reason === 'Returned to client'), 1);
    assert.strictEqual(count(inv, g => g.brand === 'Lenovo' && g.model === 'ThinkPad L14'), 1);
    assert.strictEqual(count(inv, g => g.brand === 'Not recorded' && g.model === 'Not recorded'), 1);
    assert.strictEqual(count(inv, g => g.condition === 'Poor'), 1);
    assert.deepStrictEqual(inv.dims.conditions, ['Good', 'Average', 'Poor', 'Damaged', 'Under Repair']);
  });
});

describe('retirementCurve', () => {
  const NOW = new Date(Date.UTC(2026, 10, 2));
  const bought = y => new Date(NOW.getTime() - y * 365.25 * 864e5);
  test('learns the age at which half the laptops are retired, with few early retirements', () => {
    // 100 laptops per age 1..10; the share retired rises from 0 (young) to nearly all (old), half by ~6.
    const active = [], retired = [];
    for (let age = 1; age <= 10; age++) {
      const share = age <= 3 ? 0 : age >= 9 ? 0.95 : [0.05, 0.2, 0.5, 0.75, 0.88][age - 4];
      for (let i = 0; i < 100; i++) (i < share * 100 ? retired : active).push(bought(age + 0.25));
    }
    const c = LI.retirementCurve(active, retired, NOW);
    assert.ok(c.fit.median_age > 5.5 && c.fit.median_age < 7, `median ${c.fit.median_age}`);
    assert.strictEqual(c.laptops, 1000);
    assert.ok(c.ages[1].next_12_months < 0.02);                      // a 1-year-old rarely goes
    assert.ok(c.ages[6].next_12_months > c.ages[2].next_12_months);  // older ones go sooner
    const byMonth = LI.retirementByMonth(6, c);
    assert.strictEqual(byMonth.length, 12);
    assert.ok(Math.abs(byMonth.reduce((s, x) => s + x, 0) - c.ages[6].next_12_months) < 0.06);
  });
  test('no retired laptops: no curve, no retirements predicted', () => {
    const c = LI.retirementCurve([bought(1), bought(2)], [], NOW);
    assert.strictEqual(c.fit, null);
    assert.deepStrictEqual(LI.retirementByMonth(3, c), Array(12).fill(0));
  });
});

describe('predictSelection', () => {
  const NOW = new Date(Date.UTC(2026, 10, 2));
  const yrs = y => new Date(NOW.getTime() - y * 365.25 * 864e5);
  const units = LI.classifyLaptops([
    row({ id: 1 }),                                                                            // Bangalore stock, available, new
    row({ id: 2, warranty: '2027-01-15' }),                                                    // available, warranty ends Jan 2027
    row({ id: 3, assigned: true, machine: 'CT-LT-1', stock_site: '_none', purchase_date: yrs(5.5), ram: '8' }), // Average now, Poor in ~6 months
    row({ id: 4, assigned: true, machine: 'CT-LT-2', stock_site: '_none', purchase_date: yrs(7) }),             // Poor now
    row({ id: 5, assigned: true, machine: 'CT-LT-3', stock_site: '_none', brand: 'Lenovo', model: 'ThinkPad L14', purchase_date: yrs(2018 - 2016) })
  ], { cfg, today: TODAY });
  const plan = { months: [{ key: '2026-11', label: 'Nov 2026' }, { key: '2026-12', label: 'Dec 2026' }, { key: '2027-01', label: 'Jan 2027' }],
    cities: [{ city: 'Bangalore', planned: true, demand: 3, buffer: 0, demand_by_month: [1, 0, 2] }], unit_price: 70000, price_basis: 'test price' };
  const curve = { fit: null, laptops: 0, ages: [] };

  test('a model selection gets its own outlook', () => {
    const p = LI.predictSelection(units, LI.parseFilters({ model: ['Dell|Latitude 5450'] }), { plan, curve, today: NOW });
    assert.strictEqual(p.label, 'Dell Latitude 5450');
    assert.strictEqual(p.summary.total, 4);
    assert.strictEqual(p.condition_outlook.series.Poor[0], 1);
    assert.strictEqual(p.condition_outlook.series.Poor[12], 2);       // id 3 turns poor
    assert.strictEqual(p.replacement.backlog, 1);
    assert.strictEqual(p.replacement.turning_poor_12, 1);
    assert.strictEqual(p.replacement.cost_12, 2 * 70000);
    assert.strictEqual(p.warranty.available[2], 1);                    // Jan 2027 = third month
    // Bangalore: 2 available, 1 loses warranty in Jan; 1 joiner in Nov, 2 in Jan -> short 1 in Jan
    const blr = p.stock_outlook.cities.find(c => c.city === 'Bangalore');
    assert.deepStrictEqual([blr.available, blr.warranty_loss, blr.covered, blr.short, blr.runs_out], [2, 0, 2, 1, '2027-01']);
    assert.ok(p.insights.some(i => /turn Poor/.test(i.title)));
    assert.ok(p.insights.some(i => /runs out/.test(i.title)));
  });
  test('filters combine; nothing matching gives an empty, explained result', () => {
    const p = LI.predictSelection(units, LI.parseFilters({ brand: 'Lenovo', condition: ['Good', 'Bogus'] }), { plan, curve, today: NOW });
    assert.strictEqual(p.summary.total, 1);
    assert.strictEqual(p.label, 'Lenovo laptops (good)');
    const none = LI.predictSelection(units, LI.parseFilters({ location: ['Pune'] }), { plan, curve, today: NOW });
    assert.strictEqual(none.summary.total, 0);
    assert.match(none.insights[0].title, /No laptops match/);
  });
});

describe('laptopPlan', () => {
  test('sums standard + premium per city and flags shortage, transfer and excess', () => {
    const TODAY_D = new Date(Date.UTC(2026, 10, 2));
    const c = P.normalizeConfig({ ...cfg, asset_types: { Laptop: { enabled: true, mode: 'fixed', per_joiner: 1 } }, safety_stock_pct: 0 });
    const units = (site, n, start) => Array.from({ length: n }, (_, i) => ({ id: start + i, category: 'Laptop', premium: false, site, usable: true, reason: null, grade: 'good' }));
    const forecast = P.validateForecastRows([{ month: 'Nov', city: 'Mumbai', headcount: 30 }, { month: 'Nov', city: 'Bangalore', headcount: 1 }], TODAY_D);
    const plan = P.computePlan({ cfg: c, forecast, today: TODAY_D,
      inv: { units: units('Powai', 5, 1).concat(units('Bangalore', 15, 100)), holders: [], prices: [{ category: 'Laptop', premium: false, n: 10, median: 60000 }],
        pricesAll: [], draftIds: new Set(), lastImportAt: null } });
    plan.config = c;
    const lp = LI.laptopPlan(plan);
    const mum = lp.cities.find(x => x.city === 'Mumbai'), blr = lp.cities.find(x => x.city === 'Bangalore');
    assert.strictEqual(mum.joiners, 30);
    assert.strictEqual(mum.demand, 30);
    assert.strictEqual(mum.available, 5);
    assert.strictEqual(mum.transfer_in, 14);       // Bangalore keeps 1 for its own joiner
    assert.strictEqual(mum.purchase, 11);
    assert.strictEqual(mum.status, 'shortage');
    assert.strictEqual(blr.transfer_out, 14);
    assert.strictEqual(blr.spare, 0);
    assert.strictEqual(lp.transfers[0].qty, 14);
    assert.strictEqual(lp.transfers[0].saving, 14 * 60000);
    assert.strictEqual(lp.purchases[0].qty, 11);
    assert.ok(lp.has_forecast);
  });
});
