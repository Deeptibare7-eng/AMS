// repairs.sql is additive and reversible: migrate -> assets on the new stock statuses -> roll back
// (they go back to Damaged / In Stock / Disposed; tables, module, permissions and statuses removed,
// nothing else touched) -> migrate again, on a throwaway database (it_hams_repairs_migration_test).
// Skipped when PostgreSQL is not reachable.
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');

const DB = 'it_hams_repairs_migration_test';
const root = path.join(__dirname, '..');

function cli(...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'hams-cli.js'), ...args], { cwd: root, env: { ...process.env, DB_NAME: DB }, encoding: 'utf8' });
  assert.equal(r.status, 0, `hams-cli ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

test('repairs.sql migrates, rolls back cleanly and migrates again', { timeout: 180000 }, async t => {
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
  const n = async sql => Number((await q(sql))[0].n);
  const tables = async () => (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'
    AND table_name IN ('asset_conditions', 'asset_condition_events') ORDER BY 1`)).map(r => r.table_name);
  const labels = async () => (await q(`SELECT name FROM status_labels WHERE name IN ('Faulty', 'Repaired', 'Scrapped') ORDER BY 1`)).map(r => r.name);
  assert.deepEqual(await tables(), ['asset_condition_events', 'asset_conditions']);
  assert.deepEqual(await labels(), ['Faulty', 'Repaired', 'Scrapped']);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM modules WHERE name = 'repairs' AND is_active`), 1);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM permissions WHERE module = 'repairs'`), 3);
  const others = await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name NOT IN ('asset_conditions', 'asset_condition_events')`);

  // The labels the seed adds, and one asset on each new status with a condition row.
  await q(`INSERT INTO status_labels (name, type) SELECT x, 'deployable' FROM unnest(ARRAY['Damaged', 'In Stock', 'Disposed']) x
    WHERE NOT EXISTS (SELECT 1 FROM status_labels s WHERE s.name = x)`);
  for (const [tag, label] of [['M-1', 'Faulty'], ['M-2', 'Repaired'], ['M-3', 'Scrapped'], ['M-4', 'In Stock']]) {
    const [a] = await q(`INSERT INTO assets (asset_tag, name, status_label_id) VALUES ($1, $1, (SELECT id FROM status_labels WHERE name = $2)) RETURNING id`, [tag, label]);
    if (label !== 'In Stock') await q(`INSERT INTO asset_conditions (asset_id, status) VALUES ($1, $2)`, [a.id, label.toLowerCase()]);
  }
  await q(`INSERT INTO settings (group_key, setting_key, setting_value) VALUES ('repairs', 'alerted', '{}')`);

  assert.match(cli('migrate:rollback', 'repairs.sql'), /Rolled back repairs\.sql/);
  assert.deepEqual(await tables(), []);
  assert.deepEqual(await labels(), []);
  assert.deepEqual(await q(`SELECT a.asset_tag, s.name FROM assets a LEFT JOIN status_labels s ON s.id = a.status_label_id ORDER BY 1`),
    [{ asset_tag: 'M-1', name: 'Damaged' }, { asset_tag: 'M-2', name: 'In Stock' }, { asset_tag: 'M-3', name: 'Disposed' }, { asset_tag: 'M-4', name: 'In Stock' }]);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM modules WHERE name = 'repairs'`), 0);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM permissions WHERE module = 'repairs'`), 0);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM settings WHERE group_key = 'repairs'`), 0);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM assets`), 4, 'no asset removed');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public'`), others, 'no other table touched');

  cli('migrate');
  assert.deepEqual(await tables(), ['asset_condition_events', 'asset_conditions']);
  assert.deepEqual(await labels(), ['Faulty', 'Repaired', 'Scrapped']);
  assert.match(cli('migrate'), /repairs\.sql \(already applied\)/);
});
