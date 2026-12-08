// ai_insights.sql (AI Phase 4) is additive and reversible: migrate -> a weekly insights row (one per
// week, source ai or rules) and an approved data fix (only the 3 kinds) -> roll back (only ai_insights
// and ai_data_fixes go; the asset stays, no other table or column is touched) -> migrate again, on a
// throwaway database (it_hams_insights_migration_test). Skipped when PostgreSQL is not reachable.
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');

const DB = 'it_hams_insights_migration_test';
const root = path.join(__dirname, '..');

function cli(...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'hams-cli.js'), ...args], { cwd: root, env: { ...process.env, DB_NAME: DB }, encoding: 'utf8' });
  assert.equal(r.status, 0, `hams-cli ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

test('ai_insights.sql migrates, rolls back cleanly and migrates again', { timeout: 180000 }, async t => {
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
  const NEW = ['ai_data_fixes', 'ai_insights'];
  const tables = async () => (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1`, [NEW])).map(r => r.table_name);
  const columns = () => n(`SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> ALL($1)`, [NEW]);
  assert.deepEqual(await tables(), NEW);
  const otherTables = await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> ALL($1)`, [NEW]);
  const otherColumns = await columns();

  const [a] = await q(`INSERT INTO assets (asset_tag, name, model_number) VALUES ('MIG-I1', 'MIG laptop', 'Latitude 5440') RETURNING id`);
  const [i] = await q(`INSERT INTO ai_insights (week_start, figures, summary) VALUES ('2026-12-07', '{"idle":{"idle":4}}', 'four idle') RETURNING source, created_at`);
  assert.equal(i.source, 'rules', 'the plain summary by default');
  assert.ok(i.created_at);
  await assert.rejects(() => q(`INSERT INTO ai_insights (week_start, figures, summary) VALUES ('2026-12-07', '{}', 'again')`), /duplicate key|uq_ai_insights_week/, 'one row per week');
  await assert.rejects(() => q(`INSERT INTO ai_insights (week_start, figures, summary, source) VALUES ('2026-12-14', '{}', 'x', 'gpt')`), /check constraint/, 'only ai or rules');
  const changes = JSON.stringify([{ asset_id: a.id, field: 'model_number', from: 'Dell Latitude 5440', to: 'Latitude 5440' }]);
  const [f] = await q(`INSERT INTO ai_data_fixes (kind, summary, changes) VALUES ('model_name', 'Model name', $1) RETURNING applied_at, undone_at`, [changes]);
  assert.ok(f.applied_at && !f.undone_at);
  await assert.rejects(() => q(`INSERT INTO ai_data_fixes (kind, summary, changes) VALUES ('drop_table', 'x', '[]')`), /check constraint/, 'only the 3 kinds of fix');

  assert.match(cli('migrate:rollback', 'ai_insights.sql'), /Rolled back ai_insights\.sql/);
  assert.deepEqual(await tables(), []);
  assert.equal(await n(`SELECT COUNT(*) AS n FROM assets WHERE asset_tag = 'MIG-I1' AND model_number = 'Latitude 5440'`), 1, 'the asset stays as it is');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public'`), otherTables, 'no other table touched');
  assert.equal(await columns(), otherColumns, 'no column added to or dropped from an existing table');
  assert.equal(await n(`SELECT COUNT(*) AS n FROM migrations WHERE migration = 'ai_insights.sql'`), 0);

  cli('migrate');
  assert.deepEqual(await tables(), NEW);
  assert.match(cli('migrate'), /ai_insights\.sql \(already applied\)/);
});
