// ai_invoice_details.sql is additive and reversible: migrate -> an invoice saved with its details and
// one usage line -> roll back (only invoice_details and ai_usage_log go; the procurement record and
// its asset stay, no other table or column is touched) -> migrate again, on a throwaway database
// (it_hams_invoice_migration_test). Skipped when PostgreSQL is not reachable.
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');

const DB = 'it_hams_invoice_migration_test';
const root = path.join(__dirname, '..');

function cli(...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'hams-cli.js'), ...args], { cwd: root, env: { ...process.env, DB_NAME: DB }, encoding: 'utf8' });
  assert.equal(r.status, 0, `hams-cli ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

test('ai_invoice_details.sql migrates, rolls back cleanly and migrates again', { timeout: 180000 }, async t => {
  require('dotenv').config({ path: path.join(root, '.env') });
  assert.ok(env.name.endsWith('_test'));
  const conn = database => new Client({ host: process.env.DB_HOST || '127.0.0.1', port: parseInt(process.env.DB_PORT || '5432', 10),
    user: process.env.DB_USER, password: process.env.DB_PASS, database });
  const admin = conn('postgres');
  try { await admin.connect(); } catch (err) { return t.skip(`PostgreSQL not reachable: ${err.message}`); }
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  const c = conn(DB);
  t.after(async () => {
    await c.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await admin.end();
  });

  cli('migrate');
  await c.connect();
  const q = async (sql, p) => (await c.query(sql, p)).rows;
  const n = async (sql, p) => Number((await q(sql, p))[0].n);
  const NEW = ['ai_usage_log', 'invoice_details'];
  const tables = async () => (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1`, [NEW])).map(r => r.table_name);
  const columns = () => n(`SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> ALL($1)`, [NEW]);
  assert.deepEqual(await tables(), NEW);
  const otherTables = await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> ALL($1)`, [NEW]);
  const otherColumns = await columns();

  const [p] = await q(`INSERT INTO procurement_records (invoice_number, purchase_date, total_amount) VALUES ('MIG-1', '2026-01-02', 1000) RETURNING id`);
  await q(`INSERT INTO assets (asset_tag, name, procurement_id) VALUES ('MIG-A1', 'MIG laptop', $1)`, [p.id]);
  await q(`INSERT INTO invoice_details (procurement_id, invoice_number, grand_total, units, tags_pending, raw_json) VALUES ($1, 'MIG-1', 1000, 1, 1, '{"x":1}')`, [p.id]);
  await q(`INSERT INTO ai_usage_log (feature, model, ok, input_tokens) VALUES ('invoice', 'claude-opus-5-5', TRUE, 10)`);
  await assert.rejects(() => q(`INSERT INTO invoice_details (procurement_id) VALUES ($1)`, [p.id]), /duplicate key/, 'one details row per procurement record');

  assert.match(cli('migrate:rollback', 'ai_invoice_details.sql'), /Rolled back ai_invoice_details\.sql/);
  assert.deepEqual(await tables(), []);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM procurement_records WHERE invoice_number = 'MIG-1'`), 1, 'the procurement record stays');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM assets WHERE asset_tag = 'MIG-A1' AND procurement_id = $1`, [p.id]), 1, 'and its asset, still linked');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public'`), otherTables, 'no other table touched');
  assert.equal(await columns(), otherColumns, 'no column added to or dropped from an existing table');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM migrations WHERE migration = 'ai_invoice_details.sql'`), 0);

  cli('migrate');
  assert.deepEqual(await tables(), NEW);
  assert.match(cli('migrate'), /ai_invoice_details\.sql \(already applied\)/);
});
