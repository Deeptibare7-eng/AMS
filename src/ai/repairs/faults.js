// Fault auto-tagging: a SPOC's remark ("battery drains in an hour", "screen flickering") -> Battery,
// Screen, Keyboard, Software or Other.
//
// Multinomial Naive Bayes (models/naiveBayes.js) over words, word pairs and character 3-4-grams
// (robust to typos: "batery", "keybord"), trained on the seed remarks below plus every tag a person
// chose or corrected (they win: weight 3). Confidence is calibrated (temperature fitted on every fifth
// seed remark held out). A remark with no known word (or, for typos, too few known letter groups), or
// under 45% confidence, is Other.
// A remark is data only: it is cut to 1000 characters and matched, never run.
const NaiveBayes = require('../models/naiveBayes');
const { words, charNgrams } = require('../models/text/tokenize');

const CATEGORIES = { battery: 'Battery', screen: 'Screen', keyboard: 'Keyboard', software: 'Software', other: 'Other' };

const SEED = {
  battery: ['battery drains fast', 'battery not charging', 'battery swollen', 'battery bulging', 'does not hold charge', 'dies without charger',
    'battery health low', 'charging port loose', 'adapter not charging', 'charger not working', 'battery replacement needed', 'battery draining in one hour',
    'shuts down at 40 percent', 'power adapter faulty', 'plugged in not charging', 'battery icon shows x', 'laptop dies when unplugged', 'charge drops quickly',
    'battery backup very poor', 'wont power on battery dead', 'battery overheating', 'charging light not on', 'battery error on boot', 'needs new battery'],
  screen: ['screen flickering', 'display broken', 'cracked screen', 'lines on display', 'black screen', 'no display', 'screen dead pixels',
    'display dim', 'backlight not working', 'screen cracked after fall', 'hinge broken screen loose', 'lcd damaged', 'touch screen not responding',
    'flicker on monitor', 'screen goes blank', 'display shows colours wrong', 'vertical lines on screen', 'external monitor not detected', 'brightness not working',
    'spots on the screen', 'panel broken', 'screen bleeding', 'display flicker when lid moved', 'broken lcd panel'],
  keyboard: ['keyboard not working', 'keys not working', 'some keys stuck', 'space bar broken', 'keyboard typing wrong letters', 'trackpad not working',
    'touchpad not responding', 'key fell off', 'water spilled on keyboard', 'keyboard backlight not working', 'enter key stuck', 'keys repeating',
    'mouse pad clicking', 'keyboard liquid damage', 'keyboard replacement', 'cannot type', 'several keys dead', 'touchpad jumping',
    'num pad not working', 'shift key broken', 'keyboard ribbon cable', 'keys loose', 'trackpad button broken', 'keyboard unresponsive'],
  software: ['blue screen of death', 'windows not booting', 'os corrupted', 'needs reimage', 'software crash', 'application not opening', 'slow performance virus',
    'malware detected', 'outlook not working', 'update failed', 'driver issue', 'login loop', 'bitlocker recovery', 'operating system error', 'reinstall windows',
    'boot loop', 'stuck on logo', 'license error', 'vpn not connecting', 'teams crashing', 'profile corrupted', 'domain trust failed', 'windows activation',
    'system very slow after update', 'antivirus blocked', 'bsod error'],
  other: ['wifi card faulty', 'no sound from speakers', 'usb ports not working', 'fan noise', 'overheating shuts down', 'camera not working', 'motherboard failure',
    'hard disk failure', 'ssd failed', 'hdmi port broken', 'microphone not working', 'body cracked', 'hinge broken', 'ram failure', 'bluetooth not working',
    'laptop not powering on', 'liquid damage motherboard', 'physical damage', 'loud fan', 'ethernet port damaged', 'webcam blurry', 'speaker crackling',
    'stolen recovered damaged', 'dent on body']
};

const STOP = new Set(['a', 'an', 'the', 'and', 'or', 'to', 'of', 'is', 'are', 'was', 'it', 'in', 'on', 'at', 'for', 'with', 'as',
  'after', 'when', 'very', 'some', 'few', 'has', 'have', 'my', 'me', 'please', 'this', 'that', 'its']);

function features(text) {
  const t = String(text || '').slice(0, 1000);
  const f = new Map();
  const ws = words(t).filter(w => !STOP.has(w));
  const add = (k, n = 1) => f.set(k, (f.get(k) || 0) + n);
  ws.forEach((w, i) => { add(`w:${w}`); if (i) add(`b:${ws[i - 1]}_${w}`); });
  for (const g of charNgrams(t, 3, 4)) add(`c:${g}`, 0.5);
  return f;
}

let model = null;
let learnt = 0;
// learned: [{ remarks, category }] chosen or corrected by people.
function train(learned = []) {
  const docs = [], labels = [];
  for (const [cat, list] of Object.entries(SEED)) for (const s of list) { docs.push(features(s)); labels.push(cat); }
  for (const l of learned) {
    if (!CATEGORIES[l.category] || !String(l.remarks || '').trim()) continue;
    for (let i = 0; i < 3; i++) { docs.push(features(l.remarks)); labels.push(l.category); }
  }
  // Calibrate on held-out seed remarks, then train on everything with that temperature.
  const held = docs.map((d, i) => i % 5 === 0);
  const probe = new NaiveBayes().train(docs.filter((d, i) => !held[i]), labels.filter((l, i) => !held[i]), { alpha: 0.3 });
  const T = probe.fitTemperature(docs.filter((d, i) => held[i]), labels.filter((l, i) => held[i]));
  model = new NaiveBayes().train(docs, labels, { alpha: 0.3 });
  model.params.temperature = T;
  learnt = learned.length;
  return model;
}

// -> { category, label, confidence (0-1), alternatives: [{ category, p }], words: [why] }
function tag(remarks) {
  if (!model) train();
  const text = String(remarks || '').trim();
  if (!text) return { category: 'other', label: CATEGORIES.other, confidence: 0, alternatives: [], words: [] };
  const doc = features(text);
  // Evidence: a known word, or (for typos) at least 4 known letter groups and a 70% best class.
  const knownWord = [...doc.keys()].some(k => k.startsWith('w:') && model.index.has(k));
  const knownGrams = [...doc.keys()].filter(k => k.startsWith('c:') && model.index.has(k)).length;
  const ranked = model.rank(doc, 3);
  if (!knownWord && !(knownGrams >= 4 && ranked[0].p >= 0.7)) return { category: 'other', label: CATEGORIES.other, confidence: 0, alternatives: [], words: [] };
  const best = ranked[0].p >= 0.45 ? ranked[0].value : 'other';
  const why = model.explain(doc, 3).map(x => (typeof x === 'string' ? x : x.text || x.factor || '')).filter(Boolean);
  return { category: best, label: CATEGORIES[best], confidence: Math.round(ranked[0].p * 100) / 100,
    alternatives: ranked.map(r => ({ category: r.value, p: Math.round(r.p * 100) / 100 })), words: why };
}

module.exports = { CATEGORIES, SEED, features, train, tag, learntCount: () => learnt };
