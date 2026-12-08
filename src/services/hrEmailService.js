// HR Email Upload (New Joinees): HR sends joining details by email; IT saves the email as an
// Outlook .msg and uploads it. The details are read out of the email, a person verifies (and may
// correct) them, and only then are the joinees added — through the same writer as the Excel
// import — so the existing workflow continues unchanged: agent draft → SPOC review → Allocate.
//
// Intake queue (hr_email_intake): every email lands there first as status 'review' with what was
// extracted. ingestMessage() is the single entry point and takes the source-neutral message shape
// of core/mailMessage, so a direct Outlook integration only has to call
// ingestMessage(message, { source: 'outlook' }) for each new HR mail — the queue, the
// verification screen and the save step stay as they are. The same mail (Message-ID) is never
// queued twice while it awaits review.
//
// Extraction reads, in order: tables with a header row (one joinee per row), label/value tables
// (one joinee per value column) and "Label: value" lines. Labels are matched against the names HR
// uses (Employee Name, Designation, Employment Location, CT Email ID, Date of Joining, ...);
// personal or manager emails and current/home locations are never taken for the joinee's.
const crypto = require('crypto');
const db = require('../core/db');
const audit = require('./auditService');
const stock = require('./stockSiteService');
const newJoineeService = require('./newJoineeService');
const { parseHtml } = require('../core/mailMessage');
const { HttpError, intOr } = require('../core/helpers');

const FIELDS = ['employee_id', 'name', 'email', 'designation', 'location', 'employment_status', 'date_of_joining'];
const FIELD_LABELS = {
  employee_id: 'Employee ID', name: 'Employee Name', email: 'CT Email ID', ct_id: 'CT Email ID / Employee ID', designation: 'Designation',
  location: 'Employment Location', employment_status: 'Employment Type', date_of_joining: 'Date of Joining'
};
// Extra details shown to the reviewer for context (not stored on the joinee).
const EXTRA_RE = /department|practice|business unit|^bu$|grade|band|level|reporting manager|manager name|^manager$|project|client|shift|entity|sub ?unit|vertical|division|recruiter|hr spoc|hrbp/;
const EMAIL_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const BODY_TEXT_LIMIT = 20000;

const normLabel = s => String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

// Field a label names, or null. "extra" for context details worth showing.
function fieldOf(label) {
  const l = normLabel(label);
  if (!l || l.length > 60) return null;
  const has = re => re.test(l);
  if (has(/personal|alternate|alternative|private|manager|reporting (to|head|lead)|spoc|recruiter|\bhr\b|buddy|father|mother|spouse|emergency|referr/)) {
    return has(EXTRA_RE) ? 'extra' : null;
  }
  if (has(/\b(e ?mail|mail id|email id|mail address)\b/)) return 'email';
  // Location before date: "Joining Location" / "Reporting Location" name the office.
  if (has(/location|^office$|^city$|work place|workplace|base office|joining office|^site$/)) {
    return has(/current|native|home|permanent|residen|preferred|client|hometown|present|address/) ? null : 'location';
  }
  if (has(/joining|\bdoj\b|start date|date of join|onboarding date|reporting date/)) return 'date_of_joining';
  if (has(/^(emp|employee|associate|candidate|joinee|staff)( no| number| code| id| num)$|^(ct ?id|emp id|empid|employee id|e code|ecode|psid|ps id|employee code)$/)) return 'employee_id';
  if (has(/employment type|employee type|employment status|type of employment|employment category|engagement type|hire type/)) return 'employment_status';
  if (has(/designation|job title|^title$|^role$|^position$|job role|^grade designation$/)) return 'designation';
  if (has(/^(name|full name)$|(employee|candidate|joinee|associate|new hire|new joiner|resource|consultant) ?name|name of (the )?(employee|candidate|joinee|associate|new hire|new joiner)/)) return 'name';
  if (has(EXTRA_RE)) return 'extra';
  return null;
}

// ── value clean-up ──
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = n => String(n).padStart(2, '0');
// "16th Nov 2026", "Monday, 16 November 2026", "November 16, 2026", "16/11/2026", "2026-11-16" → ISO.
function parseDate(raw) {
  let s = String(raw || '').toLowerCase().replace(/\b(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?\b\.?,?/g, ' ')
    .replace(/(\d)(st|nd|rd|th)\b/g, '$1').replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim();
  const month = w => MONTHS[w.slice(0, 3)];
  let y, m, d, x;
  if ((x = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) [y, m, d] = [+x[1], +x[2], +x[3]];
  else if ((x = s.match(/(\d{1,2})[-/. ]([a-z]{3,9})\.?[-/. ](\d{2,4})/)) && month(x[2])) [d, m, y] = [+x[1], month(x[2]), +x[3]];
  else if ((x = s.match(/([a-z]{3,9})\.? (\d{1,2}) (\d{4})/)) && month(x[1])) [m, d, y] = [month(x[1]), +x[2], +x[3]];
  else if ((x = s.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) [d, m, y] = [+x[1], +x[2], +x[3]]; // dd/mm/yyyy (India)
  else return null;
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function cleanValue(field, raw) {
  const v = String(raw || '').replace(/\s+/g, ' ').replace(/^[\s:–—=-]+/, '').trim();
  if (!v || /^(na|n\/a|nil|none|tbd|tba|-+|—)$/i.test(v)) return '';
  if (field === 'email') { const m = EMAIL_RE.exec(v); return m ? m[0].toLowerCase() : ''; }
  if (field === 'employee_id') {
    const t = v.split(/[\s,;()]+/).find(x => /\d/.test(x)) || v.split(' ')[0];
    return t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '').slice(0, 50);
  }
  if (field === 'name') return v.replace(/^(mr|mrs|ms|miss|dr)\.?\s+/i, '').slice(0, 255);
  return v.slice(0, 255);
}

// One record: { fields: {field: value}, raw: {field: text as in mail}, extras: [[label, value]] }.
function newRecord() { return { fields: {}, raw: {}, extras: [] }; }
function put(rec, label, value) {
  const f = fieldOf(label);
  if (!f) return false;
  const raw = String(value || '').replace(/\s+/g, ' ').trim();
  if (f === 'extra') {
    if (raw && rec.extras.length < 12) rec.extras.push([String(label).replace(/\s+/g, ' ').trim().replace(/:$/, ''), raw.slice(0, 200)]);
    return true;
  }
  const v = f === 'date_of_joining' ? (parseDate(raw) || '') : cleanValue(f, raw);
  if (!rec.raw[f] && raw) rec.raw[f] = raw.slice(0, 255);
  if (v && !rec.fields[f]) rec.fields[f] = v;
  return true;
}
const filled = rec => FIELDS.filter(f => rec.fields[f]).length;
const isPerson = rec => !!(rec.fields.name || rec.fields.employee_id || rec.fields.email);

// Tables: header row → a joinee per row; label column → a joinee per value column.
function fromTable(rows) {
  const out = [];
  const known = cells => cells.filter(c => { const f = fieldOf(c); return f && f !== 'extra'; }).length;
  const h = rows.findIndex(r => r.length >= 2 && known(r) >= 2 && r.some(c => ['name', 'employee_id', 'email'].includes(fieldOf(c))));
  if (h >= 0 && known(rows[h]) >= Math.min(3, rows[h].length)) {
    const header = rows[h];
    for (const r of rows.slice(h + 1)) {
      if (known(r) >= 2) break; // another header: a different table layout follows
      const rec = newRecord();
      header.forEach((label, i) => put(rec, label, r[i]));
      if (isPerson(rec)) out.push(rec);
    }
    if (out.length) return out;
  }
  const labelled = rows.filter(r => r.length >= 2 && fieldOf(r[0]));
  if (labelled.filter(r => fieldOf(r[0]) !== 'extra').length >= 2) {
    const width = Math.max(...labelled.map(r => r.length));
    for (let col = 1; col < width; col++) {
      const rec = newRecord();
      for (const r of labelled) put(rec, r[0], r[col]);
      if (isPerson(rec)) out.push(rec);
    }
  }
  // Cells holding "Label: value" lines of their own (single-cell layouts).
  if (!out.length) out.push(...fromLines(rows.flat().join('\n')));
  return out;
}

// "Label: value" / "Label<tab>value" lines; a label seen twice starts the next joinee. With no
// separator, a line that is only a label takes the next line as its value (Outlook's plain text
// of a table puts each cell on its own line).
function fromLines(text) {
  const out = [];
  let rec = newRecord();
  const lines = String(text || '').split('\n').map(l => l.trim());
  const close = () => { if (isPerson(rec) && filled(rec) >= 2) out.push(rec); rec = newRecord(); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let label = null, value = null, m;
    if ((m = /^([^:\t]{2,60}?)\s*(?::|\t|\s=\s|\s[–—-]\s)\s*(.*)$/.exec(line)) && fieldOf(m[1].replace(/^[\s•*\d.)-]+/, ''))) {
      label = m[1].replace(/^[\s•*\d.)-]+/, ''); value = m[2];
      if (!value && lines[i + 1] && !fieldOf(lines[i + 1].split(/[:\t]/)[0])) { value = lines[i + 1]; i += 1; }
    } else if (fieldOf(line) && fieldOf(line) !== 'extra' && lines[i + 1] && !fieldOf(lines[i + 1].split(/[:\t]/)[0])) {
      label = line; value = lines[i + 1]; i += 1;
    }
    if (!label) continue;
    const f = fieldOf(label);
    if (f !== 'extra' && rec.raw[f] !== undefined) close();
    put(rec, label, value);
  }
  close();
  return out;
}

const keyOf = rec => (rec.fields.employee_id || rec.fields.email || rec.fields.name || '').toLowerCase();
function merge(records) {
  const out = [];
  for (const r of records) {
    const k = keyOf(r);
    const same = k && out.find(o => keyOf(o) === k || (o.fields.email && o.fields.email === r.fields.email) ||
      (o.fields.employee_id && r.fields.employee_id && o.fields.employee_id.toLowerCase() === r.fields.employee_id.toLowerCase()));
    if (!same) { out.push(r); continue; }
    for (const f of FIELDS) {
      if (!same.fields[f] && r.fields[f]) same.fields[f] = r.fields[f];
      if (!same.raw[f] && r.raw[f]) same.raw[f] = r.raw[f];
    }
    for (const e of r.extras) if (!same.extras.some(x => x[0] === e[0])) same.extras.push(e);
  }
  return out;
}

// Joinee records found in a message (shape of core/mailMessage).
function extractJoinees(message) {
  const parsed = message.html ? parseHtml(message.html) : { text: '', tables: [] };
  const fromTables = parsed.tables.flatMap(fromTable);
  const text = message.text || parsed.text;
  const fromText = fromLines(text);
  // Tables are the reliable source; text only adds joinees/fields they don't already have.
  return merge([...fromTables, ...fromText]).filter(r => filled(r) >= 2 || (fromTables.length === 0 && isPerson(r)));
}

// ── location matching ──
const CITY_SITES = {
  mumbai: ['Powai', 'Mindspace'], bombay: ['Powai', 'Mindspace'], 'navi mumbai': ['Mindspace'], airoli: ['Mindspace'],
  thane: ['Mindspace'], pune: ['Pune EON', 'Pune Qubix'], 'pune eon': ['Pune EON'], kharadi: ['Pune EON'], hinjewadi: ['Pune Qubix'],
  bengaluru: ['Bangalore'], bangalore: ['Bangalore'], gurgaon: ['Gurugram'], gurugram: ['Gurugram'], delhi: ['Gurugram', 'Noida'],
  'new delhi': ['Gurugram', 'Noida'], ncr: ['Gurugram', 'Noida'], chennai: ['Chennai'], hyderabad: ['Hyderabad'], noida: ['Noida']
};
const normLoc = s => ` ${String(s || '').toLowerCase().replace(/citius ?tech|\bct\b|\boffice\b|\bindia\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim()} `;
const blank = s => !s.trim();

// Best office for a location as HR wrote it: { location_id, candidates: [ids], how }.
// Picks one only when it is unambiguous — or when every candidate draws laptops from the same
// stock site, where any of them gives the same recommendation (the reviewer can still change it).
function matchLocation(raw, locations) {
  const text = String(raw || '').trim();
  if (!text) return { location_id: null, candidates: [], how: 'missing' };
  const lower = text.toLowerCase();
  const exact = locations.find(l => l.name.toLowerCase() === lower) ||
    (blank(normLoc(text)) ? null : locations.find(l => normLoc(l.name) === normLoc(text)));
  if (exact) return { location_id: exact.id, candidates: [exact.id], how: 'exact' };
  const withSite = locations.map(l => ({ ...l, site: l.site !== undefined ? l.site : stock.siteOf(l.name) }));
  let cands = [];
  const site = stock.siteOf(text);
  if (site) cands = withSite.filter(l => l.site === site);
  if (!cands.length) {
    const key = Object.keys(CITY_SITES).sort((a, b) => b.length - a.length).find(c => normLoc(text).includes(` ${c} `));
    if (key) cands = withSite.filter(l => CITY_SITES[key].includes(l.site));
  }
  if (!cands.length) {
    const n = normLoc(text).trim();
    if (n.length >= 3) cands = withSite.filter(l => !blank(normLoc(l.name)) && (normLoc(l.name).includes(` ${n} `) || normLoc(text).includes(normLoc(l.name))));
  }
  if (!cands.length) return { location_id: null, candidates: [], how: 'none' };
  const sites = new Set(cands.map(l => l.site));
  if (cands.length === 1 || (sites.size === 1 && [...sites][0])) {
    // Same site: the office sharing most words with the email ("Bangalore SEZ1" → "CT Bangalore SEZ"),
    // extra words counting slightly against; then the shortest name.
    const words = s => new Set(normLoc(s).replace(/([a-z])(\d)/g, '$1 $2').trim().split(/\s+/).filter(Boolean));
    const want = words(text);
    const score = l => { const w = words(l.name); let s = 0; for (const x of w) s += want.has(x) ? 1 : -0.1; return s; };
    const best = [...cands].sort((a, b) => score(b) - score(a) || a.name.length - b.name.length || a.id - b.id)[0];
    return { location_id: best.id, candidates: cands.map(l => l.id), how: cands.length === 1 ? 'match' : 'site' };
  }
  return { location_id: null, candidates: cands.map(l => l.id), how: 'ambiguous' };
}

// The CT Email ID is the employee's ID: one field holds it. An email read from the mail wins over
// a separate number; the value is saved as both Employee ID and email (see rowsFromVerified).
const ctIdOf = r => r.fields.email || r.fields.employee_id || '';

// Local calendar date (the server runs in the office time zone), YYYY-MM-DD.
const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Rows for the verification screen, one per joinee found. A date of joining the email doesn't give
// defaults to the upload date (uploadDate) — flagged, and editable now or later.
function candidatesFor(records, locations, { uploadDate = localDate() } = {}) {
  return records.map(r => {
    const loc = matchLocation(r.raw.location || r.fields.location, locations);
    const desig = r.fields.designation ? newJoineeService.canonicalDesignation(r.fields.designation) : { value: '', known: false };
    const found = { ...r.raw };
    if (r.raw.email || r.raw.employee_id) found.ct_id = r.raw.email || r.raw.employee_id;
    return {
      include: true,
      ct_id: ctIdOf(r), name: r.fields.name || '',
      designation: desig.value || '', location_id: loc.location_id,
      employment_status: newJoineeService.employmentStatus(r.fields.employment_status) || 'Employee',
      date_of_joining: r.fields.date_of_joining || uploadDate,
      date_defaulted: !r.fields.date_of_joining,
      found, extras: r.extras,
      location_match: { how: loc.how, candidates: loc.candidates },
      // Required details the email doesn't give (a location it gives but that needs choosing is not missing).
      missing: ['ct_id', 'name', 'designation', 'location']
        .filter(f => (f === 'location' ? !r.raw.location : f === 'ct_id' ? !ctIdOf(r) : !r.fields[f])).map(f => FIELD_LABELS[f])
    };
  });
}

// Verified rows → newJoineeService.addJoinees rows. ct_id: an email is saved as the email and as
// the Employee ID; anything else (a plain number) as the Employee ID only.
function rowsFromVerified(rows) {
  return rows.map(r => {
    const id = String(r.ct_id || '').trim();
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(id);
    return {
      employee_id: isEmail ? id.toLowerCase() : id, email: isEmail ? id.toLowerCase() : '', name: r.name, designation: r.designation,
      location_id: r.location_id, employment_status: r.employment_status, date_of_joining: r.date_of_joining
    };
  });
}

async function locationList() {
  return (await db.query('SELECT id, name FROM locations WHERE deleted_at IS NULL ORDER BY name'))
    .map(l => ({ id: l.id, name: l.name, site: stock.siteOf(l.name) }));
}

// ── queue ──
// Emails queued before the CT Email ID / Employee ID field was one field (and before the date of
// joining defaulted to the upload date) open in the current shape.
function currentShape(c, uploadedAt) {
  if (c.ct_id !== undefined) return c;
  const found = { ...(c.found || {}) };
  if (found.email || found.employee_id) found.ct_id = found.email || found.employee_id;
  const missing = (c.missing || []).filter(m => m !== 'Employee ID' && m !== 'Date of Joining');
  if (!c.email && !c.employee_id) missing.unshift(FIELD_LABELS.ct_id);
  return { ...c, ct_id: c.email || c.employee_id || '', date_of_joining: c.date_of_joining || localDate(uploadedAt ? new Date(uploadedAt) : new Date()),
    date_defaulted: !c.date_of_joining, found, missing };
}

const intakeJson = r => r && ({
  id: r.id, source: r.source, status: r.status, subject: r.subject, from_name: r.from_name, from_email: r.from_email,
  received_at: r.received_at, file_name: r.file_name, attachments: r.attachments || [], created_at: r.created_at,
  created_by_name: r.created_by_name || null, processed_at: r.processed_at, processed_by_name: r.processed_by_name || null,
  candidates: (r.extracted || []).map(c => currentShape(c, r.created_at)), body_text: r.body_text || '', result: r.result || null
});

async function getIntake(id) {
  const r = await db.get(
    `SELECT i.*, cu.name AS created_by_name, pu.name AS processed_by_name FROM hr_email_intake i
       LEFT JOIN users cu ON cu.id = i.created_by LEFT JOIN users pu ON pu.id = i.processed_by WHERE i.id = $1`, [intOr(id, 0)]);
  if (!r) throw new HttpError('HR email not found.', 404);
  return intakeJson(r);
}

async function listIntakes({ status = 'review', limit = 20 } = {}) {
  const rows = await db.query(
    `SELECT i.id, i.source, i.status, i.subject, i.from_name, i.from_email, i.received_at, i.file_name, i.created_at,
            jsonb_array_length(i.extracted) AS found, cu.name AS created_by_name
       FROM hr_email_intake i LEFT JOIN users cu ON cu.id = i.created_by
      WHERE i.status = $1 ORDER BY i.created_at DESC LIMIT $2`, [status, limit]);
  return rows;
}

// Queues one email for verification. message: core/mailMessage shape. Returns the intake plus
// `previous` when the same email was processed before (it is queued again so it can be re-checked).
async function ingestMessage(message, { actor = null } = {}) {
  const source = message.source || 'msg_upload';
  // Internet Message-ID; a mail without one (e.g. never sent) is recognised by its content.
  const messageId = message.message_id ? String(message.message_id).slice(0, 500)
    : 'sha1:' + crypto.createHash('sha1').update([message.subject, message.from_email, message.received_at, message.text || message.html].join('\n')).digest('hex');
  const prior = await db.get(
    `SELECT i.id, i.status, i.processed_at, u.name AS processed_by_name FROM hr_email_intake i LEFT JOIN users u ON u.id = i.processed_by
      WHERE i.message_id = $1 ORDER BY i.id DESC LIMIT 1`, [messageId]);
  if (prior && prior.status === 'review') return { intake: await getIntake(prior.id), duplicate: 'review' };
  const locations = await locationList();
  const candidates = candidatesFor(extractJoinees(message), locations);
  const bodyText = (message.text || (message.html ? parseHtml(message.html).text : '')).slice(0, BODY_TEXT_LIMIT);
  const id = await db.insert(
    `INSERT INTO hr_email_intake (source, message_id, subject, from_name, from_email, received_at, file_name, attachments,
                                  extracted, body_text, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [source, messageId, String(message.subject || '').slice(0, 500), String(message.from_name || '').slice(0, 255),
      String(message.from_email || '').slice(0, 255), message.received_at || null, message.file_name ? String(message.file_name).slice(0, 255) : null,
      JSON.stringify(message.attachments || []), JSON.stringify(candidates), bodyText, actor ? actor.id : null]);
  await audit.log(actor ? actor.id : null, 'HR_EMAIL_UPLOADED',
    `HR email "${String(message.subject || '').slice(0, 150)}" queued for verification (${candidates.length} joinee(s) found).`);
  return { intake: await getIntake(id), duplicate: prior ? prior.status : null, previous: prior };
}

// Saves the verified joinees. rows: the reviewer's (edited) rows. Validation errors return
// { errors } and nothing is saved; otherwise the joinees go through newJoineeService.addJoinees
// (same writer and recommendation agent as the Excel import). The email body is dropped once
// the email is done with — the joinee details now live on the joinee records.
async function saveIntake(id, rows, actor) {
  id = intOr(id, 0);
  const claimed = await db.get(
    `UPDATE hr_email_intake SET status = 'saving', processed_by = $2, processed_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND (status = 'review' OR (status = 'saving' AND processed_at < CURRENT_TIMESTAMP - INTERVAL '10 minutes'))
      RETURNING id, subject`, [id, actor ? actor.id : null]);
  if (!claimed) {
    const r = await db.get('SELECT status FROM hr_email_intake WHERE id = $1', [id]);
    if (!r) throw new HttpError('HR email not found.', 404);
    throw new HttpError(r.status === 'saving' ? 'This email is being saved right now.' : `This email was already ${r.status}.`, 409);
  }
  const chosen = rowsFromVerified((Array.isArray(rows) ? rows : []).filter(r => r && r.include !== false));
  let out;
  try {
    out = await newJoineeService.addJoinees(chosen, actor, { source: 'hr_email', intakeId: id, subject: claimed.subject });
    // The form has one CT Email ID / Employee ID field.
    if (out.errors) out.errors = out.errors.map(e => (e.field === 'employee_id' || e.field === 'email' ? { ...e, field: 'ct_id', message: e.message.replace(/^Employee ID/, 'CT Email ID / Employee ID') } : e));
  } catch (err) {
    await db.run(`UPDATE hr_email_intake SET status = 'review' WHERE id = $1 AND status = 'saving'`, [id]);
    throw err;
  }
  if (out.errors) {
    await db.run(`UPDATE hr_email_intake SET status = 'review' WHERE id = $1 AND status = 'saving'`, [id]);
    return out;
  }
  const done = out.results.some(r => r.outcome === 'created' || r.outcome === 'updated' || r.outcome === 'unchanged');
  await db.run(
    `UPDATE hr_email_intake SET status = $2::varchar, result = $3, body_text = CASE WHEN $2::varchar = 'saved' THEN NULL ELSE body_text END
      WHERE id = $1`, [id, done ? 'saved' : 'review', JSON.stringify(out)]);
  return out;
}

async function discardIntake(id, actor) {
  const r = await db.get(
    `UPDATE hr_email_intake SET status = 'discarded', body_text = NULL, processed_by = $2, processed_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND status = 'review' RETURNING subject`, [intOr(id, 0), actor ? actor.id : null]);
  if (!r) throw new HttpError('This email is no longer awaiting verification.', 409);
  await audit.log(actor ? actor.id : null, 'HR_EMAIL_DISCARDED', `HR email "${String(r.subject || '').slice(0, 150)}" discarded without adding joinees.`);
  return { subject: r.subject };
}

module.exports = {
  ingestMessage, getIntake, listIntakes, saveIntake, discardIntake, locationList,
  extractJoinees, candidatesFor, rowsFromVerified, matchLocation, fieldOf, parseDate, FIELD_LABELS
};
