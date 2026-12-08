// repair_jobs.sql is additive and reversible: migrate -> a job with a step on an asset (one open job
// per asset, only the 8 stages and 16 categories) -> roll back (only asset_repairs and
// asset_repair_events go; the asset and its condition stay, no other table or column is touched)
// -> migrate again, on a throwaway database (it_hams_repair_migration_test). Skipped when
// PostgreSQL is not reachable.
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');

const DB = 'it_hams_repair_migration_test';
const root = path.join(__dirname, '..');

function cli(...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'hams-cli.js'), ...args], { cwd: root, env: { ...process.env, DB_NAME: DB }, encoding: 'utf8' });
  assert.equal(r.status, 0, `hams-cli ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

test('repair_jobs.sql migrates, rolls back cleanly and migrates again', { timeout: 180000 }, async t => {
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
  const NEW = ['asset_repair_events', 'asset_repairs'];
  const tables = async () => (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1`, [NEW])).map(r => r.table_name);
  const columns = () => n(`SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> ALL($1)`, [NEW]);
  assert.deepEqual(await tables(), NEW);
  const otherTables = await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> ALL($1)`, [NEW]);
  const otherColumns = await columns();

  const [a] = await q(`INSERT INTO assets (asset_tag, name) VALUES ('MIG-R1', 'MIG laptop') RETURNING id`);
  await q(`INSERT INTO asset_conditions (asset_id, status) VALUES ($1, 'under_repair')`, [a.id]);
  const [r] = await q(`INSERT INTO asset_repairs (asset_id, fault_category, remarks) VALUES ($1, 'display', 'flickers') RETURNING id, stage, priority, version, received_date`, [a.id]);
  assert.deepEqual([r.stage, r.priority, r.version], ['received', 'normal', 1], 'the defaults');
  assert.ok(r.received_date, 'received today by default');
  await q(`INSERT INTO asset_repair_events (repair_id, to_stage, note) VALUES ($1, 'received', 'opened')`, [r.id]);
  await assert.rejects(() => q(`INSERT INTO asset_repairs (asset_id, fault_category) VALUES ($1, 'battery')`, [a.id]), /duplicate key|uq_asset_repairs_open/, 'one open job per asset');
  await assert.rejects(() => q(`INSERT INTO asset_repairs (asset_id, fault_category, stage, closed_at) VALUES ($1, 'battery', 'fixed', NOW())`, [a.id]), /check constraint/, 'only the 8 stages');
  await assert.rejects(() => q(`INSERT INTO asset_repairs (asset_id, fault_category, closed_at) VALUES ($1, 'toaster', NOW())`, [a.id]), /check constraint/, 'only the 16 categories');
  await assert.rejects(() => q(`INSERT INTO asset_repairs (asset_id, fault_category, repair_cost, closed_at) VALUES ($1, 'ram', -1, NOW())`, [a.id]), /check constraint/, 'no negative cost');
  await q(`INSERT INTO asset_repairs (asset_id, fault_category, stage, closed_at) VALUES ($1, 'battery', 'back_to_stock', NOW())`, [a.id]);   // a closed one may sit beside it

  assert.match(cli('migrate:rollback', 'repair_jobs.sql'), /Rolled back repair_jobs\.sql/);
  assert.deepEqual(await tables(), []);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM assets WHERE asset_tag = 'MIG-R1'`), 1, 'the asset stays');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM asset_conditions WHERE asset_id = $1 AND status = 'under_repair'`, [a.id]), 1, 'and its condition');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public'`), otherTables, 'no other table touched');
  assert.equal(await columns(), otherColumns, 'no column added to or dropped from an existing table');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM migrations WHERE migration = 'repair_jobs.sql'`), 0);

  cli('migrate');
  assert.deepEqual(await tables(), NEW);
  assert.match(cli('migrate'), /repair_jobs\.sql \(already applied\)/);
});
