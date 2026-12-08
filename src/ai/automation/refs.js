// Reference rows the AI automation pages share: categories, locations, and find-or-create for
// suppliers, manufacturers and categories (by name, case-insensitive, so "DELL" finds "Dell").
const db = require('../../core/db');

async function categories() {
  return db.query('SELECT id, name FROM asset_categories WHERE deleted_at IS NULL ORDER BY name').catch(() => db.query('SELECT id, name FROM asset_categories ORDER BY name'));
}
async function locations() {
  return db.query('SELECT id, name FROM locations WHERE deleted_at IS NULL ORDER BY name');
}

function titleCase(s) {
  const t = String(s).trim();
  return t === t.toUpperCase() && t.length > 3 ? t.charAt(0) + t.slice(1).toLowerCase() : t;
}

async function findOrCreate(table, name, runner = db) {
  const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 150);
  if (!n) return null;
  const found = await runner.get(`SELECT id FROM ${table} WHERE lower(name) = lower($1) AND deleted_at IS NULL ORDER BY id LIMIT 1`, [n]);
  if (found) return found.id;
  const row = await runner.get(`INSERT INTO ${table} (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id`, [titleCase(n)]);
  if (row) return row.id;
  const again = await runner.get(`SELECT id FROM ${table} WHERE lower(name) = lower($1) ORDER BY id LIMIT 1`, [n]);
  return again ? again.id : null;
}

const supplierId = (name, t) => findOrCreate('suppliers', name, t);
const manufacturerId = (name, t) => findOrCreate('manufacturers', name, t);
const categoryId = (name, t) => findOrCreate('asset_categories', name, t);

async function statusLabel(name) {
  const r = await db.get('SELECT id FROM status_labels WHERE name = $1 LIMIT 1', [name]);
  return r ? r.id : null;
}

module.exports = { categories, locations, supplierId, manufacturerId, categoryId, statusLabel, findOrCreate };
