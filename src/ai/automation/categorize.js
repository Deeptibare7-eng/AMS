// Auto-categorise an asset from its item name (and brand/model): Laptop, Desktop, Monitor, Mobile
// Device, ... Works offline. Claude's own category (when it read an invoice) is preferred when it
// names one; this is the fallback and the check for CSV/Excel rows.
const RULES = [
  ['Laptop', 0.95, /\b(laptop|notebook|ultrabook|thinkpad|latitude|elitebook|probook|macbook|ideapad|thinkbook|vivobook|zenbook|inspiron|vostro|xps\s?1[3-7]|surface laptop|chromebook|travelmate|yoga)\b/],
  ['Desktop', 0.9, /\b(desktop|optiplex|thinkcentre|prodesk|elitedesk|vostro desktop|workstation|tower|all[- ]in[- ]one|aio|imac|mac mini|precision \d{4} tower)\b/],
  ['Thin Client', 0.9, /\b(thin client|t6[0-9]{2}|wyse|igel)\b/],
  ['Monitor', 0.95, /\b(monitor|display|lcd|led screen|p2[0-9]{3}h?|e2[0-9]{3}h|u2[0-9]{3}|thinkvision|\d{2}["”]?\s?(inch|in)\b)/],
  ['Mobile Device', 0.9, /\b(mobile|smartphone|phone|iphone|galaxy|pixel|android|ipad|tablet|oneplus|redmi)\b/],
  ['Server', 0.9, /\b(server|poweredge|proliant|thinksystem|rack mount|blade)\b/],
  ['Network Device', 0.9, /\b(switch|router|firewall|access point|wireless ap|fortigate|meraki|catalyst|aruba|sophos)\b/],
  ['Printer', 0.9, /\b(printer|laserjet|deskjet|officejet|scanner|mfp|multifunction)\b/],
  ['Accessory', 0.75, /\b(mouse|keyboard|headset|headphone|webcam|docking|dock|adapter|charger|bag|backpack|cable|hub|speaker)\b/],
  ['Component', 0.75, /\b(ram|memory module|ssd|hdd|hard drive|nvme|graphics card|gpu|motherboard|battery pack)\b/],
  ['License', 0.7, /\b(license|licence|subscription|microsoft 365|office 365|antivirus)\b/]
];

// -> { name, confidence } or null when nothing matches.
function categorize(...parts) {
  const text = parts.filter(Boolean).join(' ').toLowerCase();
  if (!text.trim()) return null;
  for (const [name, confidence, re] of RULES) if (re.test(text)) return { name, confidence };
  return null;
}

// Picks the category row for a name: exact (case-insensitive), then the usual synonyms.
const SYNONYMS = { mobile: 'Mobile Device', phone: 'Mobile Device', tablet: 'Mobile Device', network: 'Network Device', notebook: 'Laptop', pc: 'Desktop' };
function matchCategory(name, categories) {
  if (!name) return null;
  const want = String(name).trim().toLowerCase();
  const byName = new Map(categories.map(c => [c.name.toLowerCase(), c]));
  if (byName.has(want)) return byName.get(want);
  const syn = SYNONYMS[want];
  if (syn && byName.has(syn.toLowerCase())) return byName.get(syn.toLowerCase());
  return categories.find(c => c.name.toLowerCase().startsWith(want) || want.startsWith(c.name.toLowerCase())) || null;
}

module.exports = { categorize, matchCategory, RULES };
