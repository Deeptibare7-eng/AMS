// Email messages in one source-neutral shape, so every intake channel feeds the same parser:
//
//   { source, message_id, subject, from_name, from_email, received_at, text, html, attachments }
//
// readMsg() builds it from an Outlook .msg file saved from Outlook (File → Save As → "Outlook
// Message Format - Unicode"; the older ANSI format reads too). A direct Outlook integration
// (e.g. Microsoft Graph /messages) only needs its own small adapter returning the same shape —
// Graph already gives body.content as HTML — and everything after it stays unchanged.
//
// Outlook keeps the original HTML of a message only inside its compressed RTF body (HTML
// "encapsulated" in RTF, MS-OXRTFEX); the plain-text body loses table layout. readMsg() unwraps
// that HTML so tables (the usual shape of HR joining mails) can be read cell by cell.
const MsgReader = require('@kenjiuno/msgreader').default;
const { decompressRTF } = require('@kenjiuno/decompressrtf');

// ── RTF → HTML (de-encapsulation) ──
// Text inside {\*\htmltag ...} groups is original HTML; text outside them is HTML too unless
// suppressed by \htmlrtf (RTF-only rendering hints). Fonts, colours etc. are skipped.
const SKIP_DESTINATIONS = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer',
  'mhtmltag', 'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'themedata', 'datastore']);

function decoderFor(codepage) {
  try { return new TextDecoder(codepage === 65001 ? 'utf-8' : `windows-${codepage || 1252}`); } catch (e) { return new TextDecoder('windows-1252'); }
}

function rtfToHtml(rtf) {
  if (!/\\fromhtml1/.test(rtf.slice(0, 2000))) return null;
  let decoder = decoderFor(1252);
  const out = [];
  let bytes = [];
  const flush = () => { if (bytes.length) { out.push(decoder.decode(Uint8Array.from(bytes))); bytes = []; } };
  let st = { skip: false, htmltag: false, htmlrtf: false, uc: 1, star: false, fresh: true };
  const stack = [];
  let skipChars = 0; // characters to drop after \uN (its ANSI fallback)
  const emit = s => { if (!st.skip && (st.htmltag || !st.htmlrtf)) { flush(); out.push(s); } };
  const emitByte = b => { if (!st.skip && (st.htmltag || !st.htmlrtf)) bytes.push(b); };
  for (let i = 0; i < rtf.length; i++) {
    const ch = rtf[i];
    if (ch === '{') { stack.push(st); st = { ...st, star: false, fresh: true }; skipChars = 0; continue; }
    if (ch === '}') { st = stack.pop() || st; skipChars = 0; continue; }
    if (ch === '\r' || ch === '\n') continue;
    if (ch !== '\\') {
      if (skipChars > 0) { skipChars -= 1; continue; }
      st.fresh = false;
      emit(ch);
      continue;
    }
    const next = rtf[i + 1];
    if (next === "'") {
      const b = parseInt(rtf.substr(i + 2, 2), 16);
      i += 3;
      if (skipChars > 0) { skipChars -= 1; continue; }
      if (!Number.isNaN(b)) emitByte(b);
      continue;
    }
    if (!/[a-zA-Z]/.test(next || '')) {
      i += 1;
      if (next === '*') { st.star = true; continue; }
      if (skipChars > 0) { skipChars -= 1; continue; }
      if (next === '{' || next === '}' || next === '\\') emit(next);
      else if (next === '~') emit(' ');
      else if (next === '\r' || next === '\n') emit('\n');
      continue;
    }
    const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i + 1, i + 40));
    i += m[0].length;
    const word = m[1], param = m[2] === undefined ? null : Number(m[2]);
    const groupStart = st.fresh;
    st.fresh = false;
    if (word === 'htmltag') { if (groupStart || st.star) { st.htmltag = true; st.skip = false; } continue; }
    if (SKIP_DESTINATIONS.has(word) && (groupStart || st.star)) { st.skip = true; continue; }
    if (st.star && groupStart) { st.skip = true; continue; } // unknown ignorable destination
    switch (word) {
      case 'htmlrtf': st.htmlrtf = param !== 0; break;
      case 'ansicpg': flush(); decoder = decoderFor(param); break;
      case 'uc': st.uc = param === null ? 1 : param; break;
      case 'u': emit(String.fromCharCode(param < 0 ? param + 65536 : param)); skipChars = st.uc; break;
      case 'par': case 'line': emit('\n'); break;
      case 'tab': emit('\t'); break;
      default: break;
    }
  }
  flush();
  return out.join('');
}

// ── HTML → text and tables ──
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘',
  rdquo: '”', ldquo: '“', bull: '•', hellip: '…', zwj: '', zwnj: '', shy: '' };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    const v = ENTITIES[e.toLowerCase()];
    return v === undefined ? all : v;
  });
}

const BLOCK_TAGS = new Set(['p', 'div', 'br', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'hr', 'pre', 'section', 'article']);
const cleanCell = s => s.split('\n').map(l => l.replace(/[ \t ​]+/g, ' ').trim()).filter(Boolean).join('\n');

// Plain text (cells tab-separated, rows on their own line) plus every table as rows of cell
// text. A nested table is recorded on its own and its text is not repeated in the outer cell.
function parseHtml(html) {
  const src = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|head|title|xml)[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const tables = [];
  const open = [];
  const text = [];
  const cellOf = () => { const t = open[open.length - 1]; return t && t.cell; };
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9:]*)\b[^>]*?>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[3] !== undefined) {
      const s = decodeEntities(m[3].replace(/[\r\n]+/g, ' '));
      text.push(s);
      const c = cellOf();
      if (c) c.push(s);
      continue;
    }
    const closing = m[1] === '/', tag = m[2].toLowerCase();
    if (tag === 'table') {
      if (!closing) { open.push({ rows: [], row: null, cell: null }); text.push('\n'); continue; }
      const t = open.pop();
      if (t) {
        if (t.row && t.cell) t.row.push(cleanCell(t.cell.join('')));
        if (t.row && t.row.length) t.rows.push(t.row);
        const rows = t.rows.filter(r => r.some(Boolean));
        if (rows.length) tables.push(rows);
      }
      text.push('\n');
      continue;
    }
    const t = open[open.length - 1];
    if (tag === 'tr') {
      if (t) {
        if (t.row && t.cell) t.row.push(cleanCell(t.cell.join('')));
        if (t.row && t.row.length) t.rows.push(t.row);
        t.row = closing ? null : []; t.cell = null;
      }
      text.push('\n');
      continue;
    }
    if (tag === 'td' || tag === 'th') {
      if (t) {
        if (!t.row) t.row = [];
        if (t.cell) t.row.push(cleanCell(t.cell.join('')));
        t.cell = closing ? null : [];
      }
      if (!closing) text.push('\t');
      continue;
    }
    if (BLOCK_TAGS.has(tag)) {
      text.push('\n');
      const c = cellOf();
      if (c) c.push('\n');
    }
  }
  const plain = text.join('').split('\n').map(l => l.replace(/[  ​]+/g, ' ').replace(/^[ \t]+|[ \t]+$/g, ''))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: plain, tables };
}

// Message-ID from the internet headers, when the mail came from outside the organisation's
// Exchange; otherwise null (the caller falls back to subject + sender + time).
function headerMessageId(headers) {
  const m = /^message-id:\s*(<[^>\r\n]+>)/im.exec(String(headers || ''));
  return m ? m[1] : null;
}

function parseDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

class MailParseError extends Error {}

// Reads an Outlook .msg buffer into the shared message shape.
function readMsg(buffer, fileName = null) {
  if (!buffer || buffer.length < 512 || buffer.readUInt32LE(0) !== 0xE011CFD0) {
    throw new MailParseError('This is not an Outlook message file. In Outlook, open the email, choose File → Save As, pick "Outlook Message Format - Unicode (*.msg)" and upload that file.');
  }
  let d;
  try {
    d = new MsgReader(buffer).getFileData();
  } catch (err) {
    throw new MailParseError(`The Outlook message could not be read (${err.message}). Save it again as "Outlook Message Format - Unicode (*.msg)".`);
  }
  if (!d || d.error) throw new MailParseError(`The Outlook message could not be read${d && d.error ? ` (${d.error})` : ''}. Save it again as "Outlook Message Format - Unicode (*.msg)".`);
  let html = null;
  if (d.bodyHtml) html = d.bodyHtml;
  else if (d.html && d.html.length) html = Buffer.from(d.html).toString('utf8');
  else if (d.compressedRtf && d.compressedRtf.length) {
    try { html = rtfToHtml(Buffer.from(decompressRTF(Array.from(d.compressedRtf))).toString('latin1')); } catch (e) { html = null; }
  }
  return {
    source: 'msg_upload',
    message_id: d.messageId || headerMessageId(d.headers) || null,
    subject: d.subject || '',
    from_name: d.senderName || '',
    from_email: d.senderSmtpAddress || d.sentRepresentingSmtpAddress || (d.senderAddressType === 'SMTP' ? d.senderEmail : '') || '',
    received_at: parseDate(d.messageDeliveryTime) || parseDate(d.clientSubmitTime) || parseDate(d.creationTime),
    text: String(d.body || '').replace(/\r\n?/g, '\n'),
    html,
    attachments: (d.attachments || []).map(a => a.fileName || a.name).filter(Boolean),
    file_name: fileName
  };
}

module.exports = { readMsg, rtfToHtml, parseHtml, decodeEntities, MailParseError };
