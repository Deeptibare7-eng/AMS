// Plain-English questions about faulty and repaired assets -> filters, in-house (no LLM):
//   "laptops repaired twice in Pune"        repairs = 2, site in Pune's sites, type Laptop
//   "faulty Dell laptops in Bangalore"      condition faulty, model ~ dell, site Bangalore
//   "battery faults last month"             fault type battery, last fault in last month
//   "poor health laptops likely to fail"    health Poor, fault chance >= 30%
// Words it doesn't use are listed back ("ignored"), so the reading is always visible. A question is
// data only: cut to 300 characters, matched against fixed patterns and the site / model lists.
const { osaWithin } = require('../models/text/similarity');

const NUM = { once: 1, twice: 2, thrice: 3, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const n = w => (NUM[w] != null ? NUM[w] : /^\d+$/.test(w) ? Number(w) : null);
const NUMW = '(\\d+|once|twice|thrice|one|two|three|four|five|six|seven|eight|nine|ten)';
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const FAULTS = [['battery', /\b(battery|batteries|charging|charger|charge)\b/], ['screen', /\b(screen|screens|display|lcd|flicker\w*)\b/],
  ['keyboard', /\b(keyboard|keyboards|keys|trackpad|touchpad)\b/], ['software', /\b(software|windows|os|bsod|boot|reimage)\b/], ['other', /\bother faults?\b/]];
const BRANDS = ['dell', 'lenovo', 'hp', 'apple', 'macbook', 'thinkpad', 'latitude', 'precision', 'elitebook', 'zbook', 'asus', 'acer', 'surface', 'vostro', 'inspiron', 'xps'];
const STOP = new Set(['a', 'an', 'the', 'in', 'at', 'of', 'with', 'for', 'and', 'or', 'show', 'me', 'list', 'all', 'which', 'what', 'that', 'are', 'is', 'were',
  'was', 'have', 'has', 'been', 'from', 'on', 'by', 'any', 'our', 'my', 'how', 'many', 'times', 'time', 'issues', 'issue', 'problems', 'problem', 'faults', 'fault',
  'assets', 'asset', 'devices', 'device', 'units', 'status', 'location', 'site', 'office', 'currently', 'now', 'than', 'least', 'more', 'over', 'above', 'more',
  'last', 'this', 'month', 'year', 'week', 'days', 'since', 'health', 'likely', 'to', 'fail', 'soon', 'risk', 'get', 'find', 'give']);

const ALIASES = { bengaluru: 'bangalore', bangaluru: 'bangalore', blr: 'bangalore', bombay: 'mumbai', gurgaon: 'gurugram', madras: 'chennai', hyd: 'hyderabad', ncr: 'noida' };
const dateOnly = d => d.toISOString().slice(0, 10);

// vocab: { sites: [names], cities: { city: [sites] }, categories: [names] }; today: Date.
function parse(question, vocab = {}, today = new Date()) {
  const raw = String(question || '').slice(0, 300);
  let t = ` ${raw.toLowerCase().replace(/[^a-z0-9+ ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  const f = {}, chips = [];
  const take = (re, fn) => { const m = t.match(re); if (m) { fn(m); t = t.replace(m[0], ' '); } return !!m; };
  const ops = { '=': '', '>': 'more than ', '>=': 'at least ' };
  const setRepairs = (op, k) => { f.repairs = { op, n: k }; chips.push(k === 0 && op === '=' ? 'Never repaired' : `Repaired ${ops[op]}${k === 1 ? 'once' : k === 2 && op === '=' ? 'twice' : `${k} times`}`); };

  // Repair counts.
  take(/\b(never repaired|no repairs|not repaired)\b/, () => setRepairs('=', 0))
    || take(new RegExp(`\\b(?:repaired|repairs?|fixed)\\s+(?:more than|over|above)\\s+${NUMW}(?:\\s+times?)?\\b`), m => setRepairs('>', n(m[1])))
    || take(new RegExp(`\\b(?:more than|over|above)\\s+${NUMW}\\s+(?:times?|repairs?)\\b`), m => setRepairs('>', n(m[1])))
    || take(new RegExp(`\\b(?:repaired|repairs?|fixed)\\s+(?:at least|minimum)\\s+${NUMW}(?:\\s+times?)?\\b`), m => setRepairs('>=', n(m[1])))
    || take(new RegExp(`\\b(?:at least|minimum)\\s+${NUMW}\\s+(?:times?|repairs?)\\b`), m => setRepairs('>=', n(m[1])))
    || take(/\b(\d+)\+\s*(?:times?|repairs?)?\b/, m => setRepairs('>=', Number(m[1])))
    || take(new RegExp(`\\b(?:repaired|fixed)\\s+(once|twice|thrice|${NUMW.slice(1, -1)}\\s+times?)\\b`), m => setRepairs('=', n(m[1].split(' ')[0])))
    || take(new RegExp(`\\b${NUMW}\\s+repairs?\\b`), m => setRepairs('=', n(m[1])));

  // Condition.
  const status = [];
  take(/\b(under repair|in repair|at repair|being repaired|sent for repair|with the vendor)\b/, () => status.push('under_repair'));
  take(/\b(faulty|broken|damaged|defective|not working)\b/, () => status.push('faulty'));
  take(/\b(scrapped|disposed|written off|scrap)\b/, () => status.push('scrapped'));
  take(/\b(status repaired|marked repaired|currently repaired|repaired status)\b/, () => status.push('repaired'));
  take(/\b(available|in stock|spare|free)\b/, () => status.push('available'));
  if (!f.repairs && !status.includes('repaired')) take(/\b(repaired|fixed)\b/, () => setRepairs('>=', 1));
  if (status.length) { f.status = status; chips.push(`Condition: ${status.map(s => ({ under_repair: 'Under Repair', faulty: 'Faulty', scrapped: 'Scrapped', repaired: 'Repaired', available: 'Available' })[s]).join(' or ')}`); }

  // Fault type, health, risk.
  for (const [cat, re] of FAULTS) if (take(re, () => {})) { (f.faultCategory = f.faultCategory || []).push(cat); }
  if (f.faultCategory) chips.push(`Fault: ${f.faultCategory.map(c => c[0].toUpperCase() + c.slice(1)).join(' or ')}`);
  take(/\b(poor health|bad health|unhealthy|poor)\b/, () => { f.health = 'poor'; chips.push('Health: Poor'); })
    || take(/\b(watch list|on watch|watch)\b/, () => { f.health = 'watch'; chips.push('Health: Watch'); })
    || take(/\b(good health|healthy)\b/, () => { f.health = 'good'; chips.push('Health: Good'); });
  take(/\b(likely to fail|at risk|failing soon|may fail|about to fail|risky)\b/, () => { f.risk = 0.3; chips.push('Likely to fail (30%+ in 90 days)'); });

  // When (the last fault or repair).
  const now = today;
  take(/\bthis month\b/, () => { f.since = dateOnly(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))); chips.push('This month'); })
    || take(/\blast month\b/, () => { f.since = dateOnly(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))); f.until = dateOnly(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))); chips.push('Last month'); })
    || take(/\bthis year\b/, () => { f.since = `${now.getUTCFullYear()}-01-01`; chips.push('This year'); })
    || take(/\blast year\b/, () => { f.since = `${now.getUTCFullYear() - 1}-01-01`; f.until = `${now.getUTCFullYear()}-01-01`; chips.push('Last year'); })
    || take(/\b(?:last|past) (\d+) days?\b/, m => { f.since = dateOnly(new Date(now.getTime() - Number(m[1]) * 864e5)); chips.push(`Last ${m[1]} days`); })
    || take(/\b(?:last|past) week\b/, () => { f.since = dateOnly(new Date(now.getTime() - 7 * 864e5)); chips.push('Last 7 days'); })
    || take(new RegExp(`\\b(?:in|since) (${MONTHS.join('|')})\\b`), m => { const mi = MONTHS.indexOf(m[1]); const y = mi > now.getUTCMonth() ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
      f.since = dateOnly(new Date(Date.UTC(y, mi, 1))); if (!/since/.test(m[0])) f.until = dateOnly(new Date(Date.UTC(y, mi + 1, 1))); chips.push(`${/since/.test(m[0]) ? 'Since' : 'In'} ${m[1][0].toUpperCase()}${m[1].slice(1)}`); });

  // Where: site names, then cities (and their other names), then a one-letter typo of either.
  for (const [alias, city] of Object.entries(ALIASES)) t = t.replace(new RegExp(` ${alias} `, 'g'), ` ${city} `);
  const sites = (vocab.sites || []).slice().sort((a, b) => b.length - a.length);
  const found = new Set();
  for (const s of sites) { const k = ` ${s.toLowerCase()} `; if (t.includes(k)) { found.add(s); t = t.replace(k, ' '); } }
  for (const [city, list] of Object.entries(vocab.cities || {})) {
    const k = ` ${city.toLowerCase()} `;
    if (t.includes(k)) { list.forEach(s => found.add(s)); t = t.replace(k, ' '); }
  }
  for (const w of t.trim().split(' ')) {
    if (w.length < 5 || STOP.has(w)) continue;
    const s = sites.find(x => !x.includes(' ') && osaWithin(w, x.toLowerCase(), 1) <= 1);
    const c = Object.keys(vocab.cities || {}).find(x => osaWithin(w, x.toLowerCase(), 1) <= 1);
    if (s) { found.add(s); t = t.replace(` ${w} `, ' '); } else if (c) { vocab.cities[c].forEach(x => found.add(x)); t = t.replace(` ${w} `, ' '); }
  }
  if (found.size) { f.sites = [...found].sort(); chips.push(`Location: ${f.sites.join(', ')}`); }

  // What: asset type, then brand / model words.
  const cats = vocab.categories || ['Laptop', 'Desktop', 'Monitor'];
  for (const c of cats) {
    const re = new RegExp(`\\b${c.toLowerCase().replace(/s$/, '')}s?\\b`);
    if (take(re, () => {})) { f.category = c; chips.push(`Type: ${c}`); break; }
  }
  if (!f.category && take(/\b(notebooks?)\b/, () => {})) { f.category = 'Laptop'; chips.push('Type: Laptop'); }
  const brands = BRANDS.filter(b => t.includes(` ${b} `));
  brands.forEach(b => { t = t.replace(` ${b} `, ' '); });
  const modelNo = t.match(/\b([a-z]?\d{3,5}[a-z]?)\b/);
  if (modelNo && !/^\d{4}$/.test(modelNo[1]) || (modelNo && brands.length)) { brands.push(modelNo[1]); t = t.replace(modelNo[0], ' '); }
  if (brands.length) { f.model = brands; chips.push(`Model: ${brands.join(' ')}`); }

  const ignored = t.trim().split(' ').filter(w => w && !STOP.has(w) && !/^\d+$/.test(w));
  return { filters: f, chips, ignored, understood: chips.length > 0 };
}

module.exports = { parse };
