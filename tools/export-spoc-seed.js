// Export this database's Location SPOCs and site offices to database/site_spoc_seed.sql, so they
// can be committed and loaded on other machines by `npm run migrate`.
// SPOCs with a login are written by email (user ids differ between databases); contacts by name.
// Every statement is idempotent. Usage: node tools/export-spoc-seed.js
const fs = require('fs');
const path = require('path');
const db = require('../src/core/db');

(async () => {
  const spocs = await db.query(
    `SELECT CASE WHEN s.user_id IS NULL THEN
              format('INSERT INTO site_spocs (user_id, name, site, phone) SELECT NULL, %L, %L, %L WHERE NOT EXISTS (SELECT 1 FROM site_spocs WHERE site = %L AND user_id IS NULL AND LOWER(name) = LOWER(%L));',
                     s.name, s.site, s.phone, s.site, s.name)
            ELSE
              format('INSERT INTO site_spocs (user_id, name, site, phone) SELECT u.id, %L, %L, %L FROM users u WHERE LOWER(u.email) = LOWER(%L) AND u.deleted_at IS NULL ON CONFLICT (user_id, site) DO NOTHING;',
                     COALESCE(s.name, u.name), s.site, s.phone, u.email)
            END AS stmt
       FROM site_spocs s LEFT JOIN users u ON u.id = s.user_id
      WHERE s.user_id IS NULL OR u.email IS NOT NULL
      ORDER BY s.site, s.id`);
  const offices = await db.query(
    `SELECT format('INSERT INTO site_offices (site, office_name, address) VALUES (%L, %L, %L) ON CONFLICT (site) DO NOTHING;',
                   site, office_name, address) AS stmt
       FROM site_offices ORDER BY site`);

  const out = [
    '-- Location SPOCs and site offices, exported by tools/export-spoc-seed.js. Idempotent.',
    ...spocs.map(r => r.stmt),
    '',
    ...offices.map(r => r.stmt),
    ''
  ].join('\n');
  const file = path.join(__dirname, '..', 'database', 'site_spoc_seed.sql');
  fs.writeFileSync(file, out);
  console.log(`Wrote ${spocs.length} SPOC(s) and ${offices.length} office(s) to ${file}`);
  await db.pool.end();
})().catch(err => { console.error(err.message); process.exit(1); });
