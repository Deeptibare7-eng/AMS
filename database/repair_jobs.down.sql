-- Undo database/repair_jobs.sql (AI Phase 3 repair jobs). Removes only what it added: the two job
-- tables. Asset conditions, their history and the stock statuses stay as they are.
DROP TABLE IF EXISTS asset_repair_events;
DROP TABLE IF EXISTS asset_repairs;
DELETE FROM migrations WHERE migration = 'repair_jobs.sql';
