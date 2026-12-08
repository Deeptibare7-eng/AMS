-- AI automation: invoice and recycle-certificate reading (Claude), condition-based aging and the
-- issue list for faults. Reuses the existing tables (assets, procurement_records, suppliers,
-- manufacturers, asset_categories, status_labels, activity_logs); adds only what they can't hold.
-- Safe to run again. Undo: ai_automation.down.sql.

-- The physical condition someone recorded: New, Good, Fair, Poor or Damaged (NULL = not recorded;
-- Asset Aging then infers one and says so).
ALTER TABLE assets ADD COLUMN IF NOT EXISTS condition_grade VARCHAR(20);
CREATE INDEX IF NOT EXISTS idx_assets_purchase_date ON assets (purchase_date);

-- Every document the AI read: what it extracted, what the person saved (so corrections can be
-- counted), who saved it and what was created. Nothing reaches the inventory without a person's Save.
CREATE TABLE IF NOT EXISTS ai_doc_extractions (
  id SERIAL PRIMARY KEY,
  batch_id VARCHAR(40) NOT NULL,
  kind VARCHAR(20) NOT NULL DEFAULT 'invoice',          -- invoice | recycle
  file_name VARCHAR(255) NOT NULL,
  file_path VARCHAR(500),
  mime_type VARCHAR(100),
  file_size INT,
  sha256 CHAR(64),
  status VARCHAR(20) NOT NULL DEFAULT 'queued',         -- queued | reading | ready | failed | saved | discarded
  model VARCHAR(60),
  extracted JSONB,
  final JSONB,
  result JSONB,
  usage JSONB,
  error TEXT,
  created_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  saved_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  extracted_at TIMESTAMP NULL,
  saved_at TIMESTAMP NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_doc_extractions_batch ON ai_doc_extractions (batch_id);
CREATE INDEX IF NOT EXISTS idx_ai_doc_extractions_sha ON ai_doc_extractions (sha256);
CREATE INDEX IF NOT EXISTS idx_ai_doc_extractions_created ON ai_doc_extractions (created_at DESC);

-- The issue dropdown. "Others" adds a pending row for review; approving it puts it in the list.
CREATE TABLE IF NOT EXISTS issue_types (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  fault_category VARCHAR(20),                           -- battery | screen | keyboard | software | other
  status VARCHAR(20) NOT NULL DEFAULT 'active',         -- active | pending | rejected
  is_custom BOOLEAN NOT NULL DEFAULT FALSE,
  uses INT NOT NULL DEFAULT 0,
  sort_order INT NOT NULL DEFAULT 100,
  created_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TIMESTAMP NULL,
  reviewed_at TIMESTAMP NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_issue_types_name ON issue_types (lower(name));

INSERT INTO issue_types (name, fault_category, sort_order)
SELECT v.name, v.cat, v.ord FROM (VALUES
  ('Not Powering On', 'other', 10), ('Screen Damage', 'screen', 20), ('Battery Issue', 'battery', 30),
  ('Slow Performance', 'software', 40), ('Physical Damage', 'other', 50), ('Keyboard / Touchpad Not Working', 'keyboard', 60),
  ('Overheating', 'other', 70), ('Charging Problem', 'battery', 80), ('OS / Software Error', 'software', 90),
  ('No Display', 'screen', 100), ('Wi-Fi / Network Issue', 'other', 110), ('Audio Issue', 'other', 120)
) AS v(name, cat, ord)
WHERE NOT EXISTS (SELECT 1 FROM issue_types i WHERE lower(i.name) = lower(v.name));

-- The issue picked for a fault (Faulty & Repairs). Only when that feature is installed.
DO $$
BEGIN
  IF to_regclass('public.asset_condition_events') IS NOT NULL THEN
    ALTER TABLE asset_condition_events ADD COLUMN IF NOT EXISTS issue_type VARCHAR(120);
  END IF;
END $$;

-- Green Recycle is the existing "Retired - Green Recycled" label; add it where a database lacks it.
INSERT INTO status_labels (name, type, color)
SELECT 'Retired - Green Recycled', 'archived', '#22c55e'
WHERE NOT EXISTS (SELECT 1 FROM status_labels WHERE name = 'Retired - Green Recycled');
