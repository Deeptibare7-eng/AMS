-- Undo database/ai_insights.sql (AI Phase 4). Removes only what it added: the weekly insights and the
-- record of approved data fixes. Fixes already applied stay applied on the assets.
DROP TABLE IF EXISTS ai_data_fixes;
DROP TABLE IF EXISTS ai_insights;
DELETE FROM migrations WHERE migration = 'ai_insights.sql';
