-- Undo ai_automation.sql. Assets created from invoices stay (they are ordinary assets); only the
-- extraction history, the issue list and the condition column go.
DO $$
BEGIN
  IF to_regclass('public.asset_condition_events') IS NOT NULL THEN
    ALTER TABLE asset_condition_events DROP COLUMN IF EXISTS issue_type;
  END IF;
END $$;
DROP TABLE IF EXISTS issue_types;
DROP TABLE IF EXISTS ai_doc_extractions;
DROP INDEX IF EXISTS idx_assets_purchase_date;
ALTER TABLE assets DROP COLUMN IF EXISTS condition_grade;
DELETE FROM migrations WHERE migration = 'ai_automation.sql';
