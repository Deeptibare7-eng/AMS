-- AI Phase 4: the weekly insights and the data-quality fixes people approve.
--   ai_insights:   one row per week (Monday): the figures it was written from and the short summary
--                  (by Claude, or the plain template when AI is off). A report: it changes no asset.
--   ai_data_fixes: every fix a person approved on Data Quality (model name spelling, invoice link,
--                  service tag), with each asset's old value, so it can be undone.
-- Additive only: two new tables, no existing table or column changes.
-- Undo with:  node bin/hams-cli.js migrate:rollback ai_insights.sql

CREATE TABLE IF NOT EXISTS ai_insights (
  id SERIAL PRIMARY KEY,
  week_start DATE NOT NULL,
  figures JSONB NOT NULL,
  summary TEXT NOT NULL,
  source VARCHAR(10) NOT NULL DEFAULT 'rules' CHECK (source IN ('ai', 'rules')),
  model VARCHAR(60),
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_insights_week ON ai_insights (week_start);

CREATE TABLE IF NOT EXISTS ai_data_fixes (
  id SERIAL PRIMARY KEY,
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('model_name', 'invoice_link', 'service_tag')),
  summary VARCHAR(300) NOT NULL,
  changes JSONB NOT NULL,            -- [{ asset_id, field, from, to }]
  applied_by INT REFERENCES users(id) ON DELETE SET NULL,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  undone_by INT REFERENCES users(id) ON DELETE SET NULL,
  undone_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ai_data_fixes_applied ON ai_data_fixes (applied_at DESC);
