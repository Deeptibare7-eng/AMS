// Repair or scrap, when an asset is marked Faulty. Hard rules first, then cost:
//
//   software fault                      -> repair (reinstall: no parts)
//   in warranty                         -> repair (at no cost)
//   repaired 3+ times, 5+ years old, or Poor health  -> scrap
//   repair cost over half the remaining value       -> scrap, else repair
//
// Remaining value: purchase cost x (1 - age / 4 years), never below 0. Repair cost: the median of
// past repairs of that fault type with a cost recorded (3 or more), else a typical figure.
const TYPICAL = { battery: 6000, screen: 12000, keyboard: 4000, software: 0, other: 10000 };
const LIFE_YEARS = 4;
const inr = n => `₹${Math.round(n).toLocaleString('en-IN')}`;

// a: { category, years, warrantyLeftMonths, repairs, health: { band, score }, purchaseCost }; costs: { category: median }
function advise(a, costs = {}) {
  const cat = TYPICAL[a.category] !== undefined ? a.category : 'other';
  const est = costs[cat] != null ? Number(costs[cat]) : TYPICAL[cat];
  const value = a.purchaseCost > 0 && a.years != null ? Math.max(0, a.purchaseCost * (1 - a.years / LIFE_YEARS)) : null;
  const out = (action, confidence, reasons) => ({ action, label: action === 'repair' ? 'Repair' : 'Scrap and replace', confidence,
    reasons, est_cost: Math.round(est), value: value == null ? null : Math.round(value) });
  if (cat === 'software') return out('repair', 0.9, ['A software fault: reinstall or fix it, no parts needed.']);
  if (a.warrantyLeftMonths > 0) return out('repair', 0.9, [`In warranty for ${Math.round(a.warrantyLeftMonths)} more month(s): the vendor repairs it at no cost.`]);
  const scrap = [];
  if ((a.repairs || 0) >= 3) scrap.push(`Already repaired ${a.repairs} times.`);
  if ((a.years || 0) >= 5) scrap.push(`${a.years.toFixed(1)} years old.`);
  if (a.health && a.health.band === 'poor') scrap.push(`Health is Poor (${a.health.score}/100).`);
  if (scrap.length) return out('scrap', 0.85, scrap);
  if (value != null && est > value * 0.5) {
    return out('scrap', 0.7, [`Repair costs about ${inr(est)}, more than half of what it is still worth (${inr(value)}).`]);
  }
  return out('repair', value != null ? 0.75 : 0.6, [value != null
    ? `Repair costs about ${inr(est)}; it is still worth about ${inr(value)}.`
    : `Repair costs about ${inr(est)} (no purchase cost recorded to compare with).`]);
}

module.exports = { advise, TYPICAL, LIFE_YEARS };
