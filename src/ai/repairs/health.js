// Health score 0-100 per asset, from its age, warranty, repairs and faults (and the refresh-risk
// model's chance of retiring it within a year, when that model has scored it):
//
//   100  - (years old - 1) x 10, at most 40   (the first year is free)
//        - 10 out of warranty
//        - 12 per repair, at most 36
//        - 10 per fault in the last 12 months, at most 30; 5 more if the last one was within 90 days
//        - 20 x the 12-month refresh risk
//
// Good from 70, Watch from 40, else Poor. Poor-health laptops never go to new joinees.
const DAY = 864e5;
const BANDS = { good: 'Good', watch: 'Watch', poor: 'Poor' };
const bandOf = score => (score >= 70 ? 'good' : score >= 40 ? 'watch' : 'poor');

// a: { purchase_date, warranty, repairs, faults12, last_fault_at, risk }; dates as 'YYYY-MM-DD' or Date.
function score(a, today = new Date()) {
  const t0 = today.getTime();
  const reasons = [];
  let s = 100;
  const bought = a.purchase_date ? Date.parse(a.purchase_date) : NaN;
  if (!Number.isNaN(bought)) {
    const years = Math.max(0, (t0 - bought) / (365.25 * DAY));
    const p = Math.round(Math.min(40, Math.max(0, (years - 1) * 10)));
    if (p) { s -= p; reasons.push({ text: `${years.toFixed(1)} years old`, points: -p }); }
  }
  if (a.warranty && Date.parse(a.warranty) < t0) { s -= 10; reasons.push({ text: `out of warranty since ${String(a.warranty).slice(0, 10)}`, points: -10 }); }
  const repairs = Number(a.repairs) || 0;
  if (repairs) { const p = Math.min(36, repairs * 12); s -= p; reasons.push({ text: `repaired ${repairs === 1 ? 'once' : repairs === 2 ? 'twice' : `${repairs} times`}`, points: -p }); }
  const faults = Number(a.faults12) || 0;
  if (faults) { const p = Math.min(30, faults * 10); s -= p; reasons.push({ text: `${faults} fault${faults === 1 ? '' : 's'} in the last 12 months`, points: -p }); }
  if (a.last_fault_at && t0 - Date.parse(a.last_fault_at) <= 90 * DAY) { s -= 5; reasons.push({ text: 'a fault in the last 90 days', points: -5 }); }
  if (a.risk != null && Number(a.risk) > 0) {
    const p = Math.round(Number(a.risk) * 20);
    if (p) { s -= p; reasons.push({ text: `${Math.round(Number(a.risk) * 100)}% chance of retiring within a year (refresh-risk model)`, points: -p }); }
  }
  const value = Math.max(0, Math.min(100, Math.round(s)));
  const band = bandOf(value);
  if (!reasons.length) reasons.push({ text: 'new, in warranty, no faults or repairs', points: 0 });
  return { score: value, band, label: BANDS[band], reasons };
}

module.exports = { score, bandOf, BANDS };
