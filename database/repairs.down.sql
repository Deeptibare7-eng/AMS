-- Rollback of repairs.sql (run by: node bin/hams-cli.js migrate:rollback repairs.sql).
-- Assets on the new stock statuses go back to the nearest existing one (Faulty -> Damaged,
-- Repaired -> In Stock, Scrapped -> Disposed) before those statuses are removed; then the tables,
-- the module, its permissions and settings go. No other row is touched.

UPDATE assets SET status_label_id = (SELECT id FROM status_labels WHERE name = 'Damaged')
 WHERE status_label_id = (SELECT id FROM status_labels WHERE name = 'Faulty');
UPDATE assets SET status_label_id = (SELECT id FROM status_labels WHERE name = 'In Stock')
 WHERE status_label_id = (SELECT id FROM status_labels WHERE name = 'Repaired');
UPDATE assets SET status_label_id = (SELECT id FROM status_labels WHERE name = 'Disposed')
 WHERE status_label_id = (SELECT id FROM status_labels WHERE name = 'Scrapped');
DELETE FROM status_labels WHERE name IN ('Faulty', 'Repaired', 'Scrapped');

DROP TABLE IF EXISTS asset_condition_events;
DROP TABLE IF EXISTS asset_conditions;

DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE module = 'repairs');
DELETE FROM permissions WHERE module = 'repairs';
DELETE FROM modules WHERE name = 'repairs';

DELETE FROM settings_history WHERE setting_id IN (
  SELECT id FROM settings
   WHERE group_key = 'repairs'
      OR (group_key = 'scheduler_state' AND setting_key LIKE 'repair\_%')
      OR (group_key = 'automation' AND setting_key LIKE 'job\_repair\_%'));
DELETE FROM settings
 WHERE group_key = 'repairs'
    OR (group_key = 'scheduler_state' AND setting_key LIKE 'repair\_%')
    OR (group_key = 'automation' AND setting_key LIKE 'job\_repair\_%');
