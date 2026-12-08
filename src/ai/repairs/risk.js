// Which assets are likely to fail soon: the chance of a fault in the next 90 days.
//
// Faults are recorded only since tracking began (Faulty & Repairs installed, or the first repair on
// record), so time is counted from then: laptop-years = min(age, 3 years, time tracked). A rate learnt
// from the data counts only as far as there are faults behind it (limited-fluctuation credibility,
// Z = min(1, sqrt(faults / 30))): with none recorded yet, a typical laptop's rate (0.15 a year) stands,
// rather than reading "nothing recorded" as "never fails".
//   fleet rate   Z x (faults / laptop-years) + (1 - Z) x 0.15
//   model rate   Z x (its faults / its laptop-years) + (1 - Z) x fleet rate
//   asset rate   (model rate x 2 + its faults) / (2 + its years tracked)      Gamma-Poisson: 2 laptop-years of prior
// then x (1 + 0.25 per year past 3 years old), and P(fault in d days) = 1 - exp(-rate x d / 365).
const PRIOR = { rate: 0.15 };
const FULL_CREDIBILITY = 30;
const ASSET_K = 2;
const WINDOW = 3;

const credibility = faults => Math.min(1, Math.sqrt(faults / FULL_CREDIBILITY));
const blend = (faults, years, prior) => {
  const z = credibility(faults);
  return z && years > 0 ? z * (faults / years) + (1 - z) * prior : prior;
};
const tracked = (age, observedYears) => Math.min(WINDOW, Math.max(0, Number(age) || 0), observedYears);

// fleet: [{ model, years (age), faults }]; observedYears: how long faults have been recorded.
// -> { fleet, faults, years, observedYears, models: Map(model -> { rate, faults, years, units }) }
function fit(fleet, { observedYears = Infinity } = {}) {
  let F = 0, Y = 0;
  const by = new Map();
  for (const a of fleet) {
    const y = tracked(a.years, observedYears), f = Number(a.faults) || 0;
    F += f; Y += y;
    const k = a.model || '?';
    const m = by.get(k) || { faults: 0, years: 0, units: 0 };
    m.faults += f; m.years += y; m.units += 1;
    by.set(k, m);
  }
  const fleetRate = blend(F, Y, PRIOR.rate);
  const models = new Map();
  for (const [k, m] of by) models.set(k, { ...m, rate: blend(m.faults, m.years, fleetRate) });
  return { fleet: fleetRate, faults: F, years: Y, observedYears, models };
}

// a: { model, years, faults } -> { p, rate, reasons }
function chance(a, fitted, days = 90) {
  const m = fitted.models.get(a.model || '?');
  const modelRate = m ? m.rate : fitted.fleet;
  const y = tracked(a.years, fitted.observedYears == null ? Infinity : fitted.observedYears), f = Number(a.faults) || 0;
  const own = (modelRate * ASSET_K + f) / (ASSET_K + y);
  const ageFactor = 1 + Math.max(0, (Number(a.years) || 0) - 3) * 0.25;
  const rate = own * ageFactor;
  const p = 1 - Math.exp(-rate * days / 365);
  const reasons = [];
  if (m && m.faults) reasons.push(`${a.model}: ${m.faults} fault${m.faults === 1 ? '' : 's'} recorded (${modelRate.toFixed(2)} a year)`);
  if (f) reasons.push(`${f} fault${f === 1 ? '' : 's'} of its own`);
  if (ageFactor > 1) reasons.push(`${(Number(a.years) || 0).toFixed(1)} years old: faults get likelier`);
  if (!reasons.length) {
    reasons.push(fitted.faults ? `the fleet's rate (${fitted.fleet.toFixed(2)} faults a year)` : `no faults recorded yet: a typical laptop's rate (${PRIOR.rate} a year)`);
  }
  return { p: Math.round(p * 1000) / 1000, rate: Math.round(rate * 1000) / 1000, reasons };
}

module.exports = { fit, chance, PRIOR, FULL_CREDIBILITY };
