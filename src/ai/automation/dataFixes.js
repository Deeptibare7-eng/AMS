// AI Phase 4: the Data Quality checker (/ai/data-quality). Plain rules over the register, no AI:
//   - missing service tags: no serial, or a placeholder ("NA", "0", "TBD"...);
//   - duplicate serials: the same serial once spaces, dashes and case are ignored;
//   - assets with no invoice: linkable to an invoice already on file (their "Invoice No." matches
//     exactly one procurement record), placeholder invoice numbers, client/vendor-provided assets,
//     and invoice numbers with no record yet;
//   - inconsistent model names: spellings of one model ("Dell Latitude 5440" / "Latitude 5440");
//   - dates to check: bought before 2005 or in the future, warranty ending before the purchase,
//     and stock idle for more than 5 years.
// Fixes are suggestions. Nothing changes until a person with assets.edit approves one; each approved
// fix is stored in ai_data_fixes with every asset's old value, so it can be undone. Only assets in the
// person's location scope are read or changed.
const db = require('../../core/db');
const audit = require('../../services/auditService');
const lifecycle = require('../../services/assetLifecycleService');
const { HttpError } = require('../../core/helpers');
const { scopeSql } = require('./forecast');
const { NOT_PHYSICAL } = require('./aging');

const KINDS = { model_name: 'Model name spelling', invoice_link: 'Invoice link', service_tag: 'Service tag' };
const PLACEHOLDER_SERIAL = '^(n/?a|n\\.a\\.?|nil|none|null|tbd|tba|unknown|not available|no serial|test|x+|-+|0+|\\?+)$';
const PLACEHOLDER_INVOICE = '^(n/?a|n\\.a\\.?|nil|none|null|tbd|tba|-+|0+|\\.|unknown|not available)?$';
const PROVIDED = '(client|customer)\\s*provided|wilco|fec asset|loan(er)?\\b|leased';
const MAKERS = ['dell', 'hp', 'hewlett packard', 'lenovo', 'apple', 'asus', 'acer', 'microsoft', 'samsung', 'toshiba', 'fujitsu', 'lg', 'cisco'];
const STALE_STOCK_DAYS = 5 * 365;
const LIST = 50;

const live = scope => `a.deleted_at IS NULL AND a.status <> 'archived'${scope}`;
const physical = `lower(COALESCE(c.name, '')) !~ '${NOT_PHYSICAL}'`;
const serialKey = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const invoiceKey = v => String(v || '').trim().toUpperCase();

// "Dell Latitude 5440" and "latitude  5440" -> "latitude5440"; "Latitude E5440" stays apart.
function modelKey(model, maker) {
  let s = String(model || '').toLowerCase().trim();
  const makers = [String(maker || '').toLowerCase().trim(), ...MAKERS].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const m of makers) if (s.startsWith(m + ' ')) { s = s.slice(m.length + 1); break; }
  return s.replace(/[^a-z0-9]/g, '');
}

// ---------------- the checks ----------------
async function missingTags(user, limit = LIST) {
  const params = [PLACEHOLDER_SERIAL];
  const scope = await scopeSql(user, params);
  const where = `${live(scope)} AND ${physical} AND (btrim(COALESCE(a.serial_number, '')) = '' OR lower(btrim(a.serial_number)) ~ $1)`;
  const [n, rows] = await Promise.all([
    db.get(`SELECT COUNT(*)::int AS n FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id WHERE ${where}`, params),
    db.query(`SELECT a.id, a.asset_tag, a.name, a.model_number, a.serial_number, c.name AS category, u.name AS holder
      FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id LEFT JOIN users u ON u.id = a.assigned_to
      WHERE ${where} ORDER BY a.asset_tag LIMIT ${Number(limit)}`, params)
  ]);
  return { total: n.n, rows };
}

async function duplicateSerials(user, limit = LIST) {
  const params = [PLACEHOLDER_SERIAL];
  const scope = await scopeSql(user, params);
  const groups = await db.query(`SELECT upper(regexp_replace(a.serial_number, '[^A-Za-z0-9]', '', 'g')) AS k, COUNT(*)::int AS n,
      json_agg(json_build_object('id', a.id, 'asset_tag', a.asset_tag, 'serial', a.serial_number, 'model', a.model_number, 'status', a.status) ORDER BY a.id) AS assets
    FROM assets a WHERE ${live(scope)} AND btrim(COALESCE(a.serial_number, '')) <> '' AND lower(btrim(a.serial_number)) !~ $1
      AND length(regexp_replace(a.serial_number, '[^A-Za-z0-9]', '', 'g')) >= 4
    GROUP BY 1 HAVING COUNT(*) > 1 ORDER BY 2 DESC, 1`, params);
  return { groups: groups.length, assets: groups.reduce((s, g) => s + g.n, 0), rows: groups.slice(0, limit) };
}

async function noInvoice(user, limit = LIST) {
  const params = [PLACEHOLDER_INVOICE, PROVIDED];
  const scope = await scopeSql(user, params);
  const inv = `btrim(COALESCE(a.custom_fields_data->>'Invoice No.', ''))`;
  const base = `FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id WHERE ${live(scope)} AND ${physical} AND a.procurement_id IS NULL`;
  const [counts, linkable, unknown] = await Promise.all([
    db.get(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE lower(${inv}) ~ $1)::int AS placeholder,
        COUNT(*) FILTER (WHERE lower(${inv}) !~ $1 AND ${inv} ~* $2)::int AS provided
      ${base}`, params),
    db.query(`SELECT p.id AS procurement_id, p.invoice_number, p.po_number, TO_CHAR(p.purchase_date, 'YYYY-MM-DD') AS purchase_date, v.name AS vendor,
        COUNT(*)::int AS n, json_agg(a.asset_tag ORDER BY a.asset_tag) AS tags
      FROM assets a LEFT JOIN asset_categories c ON c.id = a.category_id
      JOIN procurement_records p ON p.deleted_at IS NULL AND upper(btrim(p.invoice_number)) = upper(${inv})
      LEFT JOIN suppliers v ON v.id = p.vendor_id
      WHERE ${live(scope)} AND ${physical} AND a.procurement_id IS NULL AND lower(${inv}) !~ $1 AND ${inv} !~* $2
        AND (SELECT COUNT(*) FROM procurement_records p2 WHERE p2.deleted_at IS NULL AND upper(btrim(p2.invoice_number)) = upper(${inv})) = 1
      GROUP BY p.id, p.invoice_number, p.po_number, p.purchase_date, v.name ORDER BY 6 DESC, p.invoice_number`, params),
    db.query(`SELECT ${inv} AS invoice, COUNT(*)::int AS n ${base} AND lower(${inv}) !~ $1 AND ${inv} !~* $2
        AND NOT EXISTS (SELECT 1 FROM procurement_records pr WHERE pr.deleted_at IS NULL AND upper(btrim(pr.invoice_number)) = upper(${inv}))
      GROUP BY 1 ORDER BY 2 DESC, 1`, params)
  ]);
  const links = linkable;
  return {
    total: counts.total, placeholder: counts.placeholder, provided: counts.provided,
    linkable: links.reduce((s, r) => s + r.n, 0), link_groups: links.length, links: links.slice(0, limit).map(r => ({ ...r, tags: r.tags.slice(0, 12), more: Math.max(0, r.tags.length - 12) })),
    unknown: unknown.reduce((s, r) => s + r.n, 0), unknown_numbers: unknown.length, unknown_top: unknown.slice(0, 20)
  };
}

async function modelVariants(user, limit = LIST) {
  const params = [];
  const scope = await scopeSql(user, params);
  const rows = await db.query(`SELECT a.model_number AS spelling, m.name AS maker, COUNT(*)::int AS n FROM assets a LEFT JOIN manufacturers m ON m.id = a.manufacturer_id
    WHERE a.deleted_at IS NULL${scope} AND btrim(COALESCE(a.model_number, '')) <> '' GROUP BY 1, 2`, params);
  const groups = new Map();
  for (const r of rows) {
    const k = modelKey(r.spelling, r.maker);
    if (k.length < 3) continue;
    const g = groups.get(k) || { key: k, spellings: new Map() };
    g.spellings.set(r.spelling, (g.spellings.get(r.spelling) || 0) + r.n);
    groups.set(k, g);
  }
  const out = [...groups.values()].filter(g => g.spellings.size > 1).map(g => {
    const spellings = [...g.spellings].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.length - b.name.length || a.name.localeCompare(b.name));
    return { key: g.key, suggested: spellings[0].name, spellings, assets: spellings.reduce((s, x) => s + x.n, 0), to_change: spellings.slice(1).reduce((s, x) => s + x.n, 0) };
  }).sort((a, b) => b.to_change - a.to_change || a.key.localeCompare(b.key));
  return { groups: out.length, assets: out.reduce((s, g) => s + g.to_change, 0), rows: out.slice(0, limit) };
}

async function oddDates(user, limit = LIST) {
  const params = [];
  const scope = await scopeSql(user, params);
  const rule = `CASE WHEN a.purchase_date < DATE '2005-01-01' THEN 'Bought before 2005' WHEN a.purchase_date > CURRENT_DATE THEN 'Bought in the future'
      WHEN a.warranty_expiry < a.purchase_date THEN 'Warranty ends before it was bought' END`;
  const rows = await db.query(`SELECT a.id, a.asset_tag, a.name, a.model_number, TO_CHAR(a.purchase_date, 'YYYY-MM-DD') AS purchase_date,
      TO_CHAR(a.warranty_expiry, 'YYYY-MM-DD') AS warranty_expiry, ${rule} AS problem
    FROM assets a WHERE ${live(scope)} AND ${rule} IS NOT NULL ORDER BY a.purchase_date NULLS LAST, a.id`, params);
  let stale = { total: 0, rows: [] };
  try {
    const idle = await require('./joinees').idle({ limit: 1e6 });
    const s = await require('../../services/authorizationService').locationScopeFor(user);
    let old = idle.oldest.filter(r => r.days > STALE_STOCK_DAYS);
    if (!s.global && s.location_ids.length && old.length) {
      const ok = new Set((await db.query('SELECT id FROM assets WHERE id = ANY($1::int[]) AND location_id = ANY($2::int[])', [old.map(r => r.id), s.location_ids.map(Number)])).map(r => r.id));
      old = old.filter(r => ok.has(r.id));
    }
    stale = { total: old.length, rows: old.slice(0, limit) };
  } catch (_) { /* idle stock is optional here */ }
  return { total: rows.length, rows: rows.slice(0, limit), stale, staleYears: STALE_STOCK_DAYS / 365 };
}

async function report(user) {
  const [tags, dupes, invoices, models, dates] = await Promise.all([missingTags(user), duplicateSerials(user), noInvoice(user), modelVariants(user), oddDates(user)]);
  return { tags, dupes, invoices, models, dates };
}

// The headline numbers (weekly insights, AI Dashboard).
async function counts(user = null) {
  const r = await report(user);
  return { missing_service_tags: r.tags.total, duplicate_serial_groups: r.dupes.groups, no_invoice: r.invoices.total, linkable_to_invoice: r.invoices.linkable,
    model_name_variants: r.models.groups, model_names_to_tidy: r.models.assets, odd_dates: r.dates.total, stale_stock: r.dates.stale.total };
}

// ---------------- approving a fix ----------------
async function record(kind, summary, changes, user) {
  const fix = await db.insert(`INSERT INTO ai_data_fixes (kind, summary, changes, applied_by) VALUES ($1, $2, $3::jsonb, $4)`,
    [kind, summary.slice(0, 300), JSON.stringify(changes), user ? user.id : null]);
  await audit.log(user ? user.id : null, 'AI_DATA_FIX', `Data quality fix #${fix}: ${summary} (${changes.length} asset(s)).`.slice(0, 2000));
  for (const c of changes.slice(0, 500)) {
    await lifecycle.record({ asset_id: c.asset_id, event_type: 'data_fix', title: `Data quality: ${KINDS[kind]} corrected`,
      detail: `${c.field}: "${c.from == null ? '' : c.from}" → "${c.to}" (fix #${fix} on Data Quality)`, actor: user });
  }
  return fix;
}

// Rename every spelling of one model to the chosen spelling. input: { key, to }.
async function fixModel(input, user) {
  const key = String(input.key || '');
  const to = String(input.to || '').trim();
  const group = (await modelVariants(user, 1e6)).rows.find(g => g.key === key);
  if (!group) throw new HttpError('Those model names already match: nothing to change.', 409);
  if (!group.spellings.some(s => s.name === to)) throw new HttpError('Pick one of the spellings shown.', 422);
  const from = group.spellings.map(s => s.name).filter(s => s !== to);
  const params = [to, from];
  const scope = await scopeSql(user, params);
  // The self-join reads each row as it was before the update: the old spelling, for undo.
  const changed = await db.query(`UPDATE assets a SET model_number = $1, updated_at = CURRENT_TIMESTAMP FROM assets o
    WHERE o.id = a.id AND a.deleted_at IS NULL AND a.model_number = ANY($2::text[])${scope} RETURNING a.id, o.model_number AS old`, params);
  if (!changed.length) throw new HttpError('Nothing to change: the names were already tidied.', 409);
  const changes = changed.map(r => ({ asset_id: r.id, field: 'model_number', from: r.old, to }));
  const fix = await record('model_name', `Model name "${from.join('", "')}" → "${to}"`, changes, user);
  return { fix, changed: changes.length, message: `${changes.length} asset(s) renamed to "${to}".` };
}

// Link the assets whose "Invoice No." matches one procurement record. input: { procurement_id }.
async function fixInvoice(input, user) {
  const id = parseInt(input.procurement_id, 10);
  const p = id ? await db.get('SELECT id, invoice_number FROM procurement_records WHERE id = $1 AND deleted_at IS NULL', [id]) : null;
  if (!p || !p.invoice_number) throw new HttpError('That invoice is not on file.', 404);
  const same = await db.get('SELECT COUNT(*)::int AS n FROM procurement_records WHERE deleted_at IS NULL AND upper(btrim(invoice_number)) = upper(btrim($1))', [p.invoice_number]);
  if (same.n !== 1) throw new HttpError(`More than one record has invoice number ${p.invoice_number}: link these on the asset instead.`, 409);
  const params = [p.id, invoiceKey(p.invoice_number)];
  const scope = await scopeSql(user, params);
  const changed = await db.query(`UPDATE assets a SET procurement_id = $1, updated_at = CURRENT_TIMESTAMP
    WHERE a.deleted_at IS NULL AND a.procurement_id IS NULL AND upper(btrim(COALESCE(a.custom_fields_data->>'Invoice No.', ''))) = $2${scope}
    RETURNING a.id`, params);
  if (!changed.length) throw new HttpError('Nothing to link: these assets already have an invoice.', 409);
  const changes = changed.map(r => ({ asset_id: r.id, field: 'procurement_id', from: null, to: p.id }));
  const fix = await record('invoice_link', `Linked to invoice ${p.invoice_number}`, changes, user);
  return { fix, changed: changes.length, message: `${changes.length} asset(s) linked to invoice ${p.invoice_number}.` };
}

// Record the real service tag (serial) of one asset. input: { asset_id, serial }.
async function fixTag(input, user) {
  const id = parseInt(input.asset_id, 10);
  const serial = String(input.serial || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._/-]{2,59}$/.test(serial)) throw new HttpError('A service tag is 3 to 60 letters or digits (dashes, dots and slashes allowed).', 422);
  if (new RegExp(PLACEHOLDER_SERIAL, 'i').test(serial.toLowerCase())) throw new HttpError(`"${serial}" is a placeholder, not a service tag.`, 422);
  const params = [id];
  const scope = await scopeSql(user, params);
  const a = await db.get(`SELECT a.id, a.asset_tag, a.serial_number FROM assets a WHERE a.id = $1 AND a.deleted_at IS NULL${scope}`, params);
  if (!a) throw new HttpError('Asset not found.', 404);
  if (serialKey(a.serial_number) === serialKey(serial)) throw new HttpError('That is already its serial.', 409);
  const clash = await db.get(`SELECT asset_tag FROM assets WHERE deleted_at IS NULL AND id <> $1 AND upper(regexp_replace(COALESCE(serial_number, ''), '[^A-Za-z0-9]', '', 'g')) = $2 LIMIT 1`, [id, serialKey(serial)]);
  if (clash) throw new HttpError(`${clash.asset_tag} already has serial ${serial}.`, 409);
  const changed = await db.query('UPDATE assets SET serial_number = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND serial_number IS NOT DISTINCT FROM $3 RETURNING id', [serial, id, a.serial_number]);
  if (!changed.length) throw new HttpError('The serial changed meanwhile: reload and try again.', 409);
  const fix = await record('service_tag', `${a.asset_tag}: service tag set to ${serial}`, [{ asset_id: id, field: 'serial_number', from: a.serial_number, to: serial }], user);
  return { fix, changed: 1, message: `${a.asset_tag}: service tag ${serial} saved.` };
}

async function apply(kind, input, user) {
  if (kind === 'model_name') return fixModel(input || {}, user);
  if (kind === 'invoice_link') return fixInvoice(input || {}, user);
  if (kind === 'service_tag') return fixTag(input || {}, user);
  throw new HttpError('Unknown fix.', 422);
}

// Put back the old values, where nobody has changed the asset since (those are left and counted).
const FIELDS = { model_number: 'model_number', procurement_id: 'procurement_id', serial_number: 'serial_number' };
async function undo(fixId, user) {
  const fix = await db.get('SELECT * FROM ai_data_fixes WHERE id = $1', [fixId]);
  if (!fix) throw new HttpError('Fix not found.', 404);
  if (fix.undone_at) throw new HttpError('This fix was already undone.', 409);
  let restored = 0, skipped = 0;
  await db.tx(async t => {
    for (const c of fix.changes) {
      const col = FIELDS[c.field];
      if (!col) { skipped++; continue; }
      const r = await t.query(`UPDATE assets SET ${col} = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND ${col}::text IS NOT DISTINCT FROM $3::text RETURNING id`,
        [c.from, c.asset_id, c.to == null ? null : String(c.to)]);
      if (r.length) restored++; else skipped++;
    }
    await t.run('UPDATE ai_data_fixes SET undone_by = $1, undone_at = CURRENT_TIMESTAMP WHERE id = $2', [user ? user.id : null, fixId]);
  });
  await audit.log(user ? user.id : null, 'AI_DATA_FIX_UNDONE', `Data quality fix #${fixId} undone: ${restored} asset(s) restored${skipped ? `, ${skipped} left as they were (changed since)` : ''}.`);
  return { restored, skipped, message: `Fix #${fixId} undone: ${restored} asset(s) restored${skipped ? `; ${skipped} changed since and were left alone` : ''}.` };
}

async function recent(limit = 20) {
  return db.query(`SELECT f.id, f.kind, f.summary, jsonb_array_length(f.changes)::int AS n, TO_CHAR(f.applied_at, 'YYYY-MM-DD HH24:MI') AS applied_at,
      ua.name AS applied_by, TO_CHAR(f.undone_at, 'YYYY-MM-DD HH24:MI') AS undone_at, uu.name AS undone_by
    FROM ai_data_fixes f LEFT JOIN users ua ON ua.id = f.applied_by LEFT JOIN users uu ON uu.id = f.undone_by
    ORDER BY f.applied_at DESC, f.id DESC LIMIT $1`, [limit]).catch(() => []);
}

module.exports = { KINDS, PLACEHOLDER_SERIAL, STALE_STOCK_DAYS, modelKey, serialKey, missingTags, duplicateSerials, noInvoice, modelVariants, oddDates,
  report, counts, apply, undo, recent };
