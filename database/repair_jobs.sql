-- AI Phase 3: repair jobs. One asset -> many repair records, each moving through
--   Received -> Diagnosing -> Sent to Vendor -> Awaiting Parts -> Repaired -> Returned to User / Back to Stock
--   (or Scrapped at any point),
-- with every step kept in asset_repair_events. The asset's existing condition (asset_conditions,
-- services/repairs) follows the job: Under Repair while it is open, then Repaired, Available or
-- Scrapped, so the stock status, dashboard, health scores and New Joinees keep working.
-- Additive only: two new tables, no existing table or column changes.
-- Undo with:  node bin/hams-cli.js migrate:rollback repair_jobs.sql

CREATE TABLE IF NOT EXISTS asset_repairs (
  id SERIAL PRIMARY KEY,
  asset_id INT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  stage VARCHAR(20) NOT NULL DEFAULT 'received'
    CHECK (stage IN ('received', 'diagnosing', 'sent_to_vendor', 'awaiting_parts', 'repaired', 'returned_to_user', 'back_to_stock', 'scrapped')),
  -- The fault.
  fault_category VARCHAR(20) NOT NULL
    CHECK (fault_category IN ('display', 'keyboard', 'touchpad', 'battery', 'charging', 'motherboard', 'storage', 'ram', 'overheating',
                              'audio', 'camera', 'network', 'os_software', 'physical_damage', 'liquid_damage', 'other')),
  fault_other VARCHAR(150),                -- required when the category is Other
  remarks TEXT,
  priority VARCHAR(10) NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  received_date DATE NOT NULL DEFAULT CURRENT_DATE,
  received_from INT NULL REFERENCES users(id) ON DELETE SET NULL,
  -- The repair.
  repair_type VARCHAR(20) CHECK (repair_type IN ('in_house', 'vendor', 'warranty_claim')),
  vendor VARCHAR(150),
  repair_cost NUMERIC(12,2) CHECK (repair_cost IS NULL OR repair_cost >= 0),
  sent_date DATE,
  expected_return_date DATE,
  returned_date DATE,
  -- What the checks said when the job was opened (the person saw them before saving).
  ai_suggestion JSONB,                     -- the suggested fault category, its source and whether it was kept
  checks JSONB,                            -- warranty, repeat failures, repair-or-replace advice
  closed_at TIMESTAMP,
  version INT NOT NULL DEFAULT 1,
  created_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- One open repair job per asset.
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_repairs_open ON asset_repairs (asset_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_asset_repairs_asset ON asset_repairs (asset_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_asset_repairs_stage ON asset_repairs (stage) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_asset_repairs_created ON asset_repairs (created_at);

-- Every step of a job: the stage change (or a details edit), a note, what changed, who and when.
CREATE TABLE IF NOT EXISTS asset_repair_events (
  id SERIAL PRIMARY KEY,
  repair_id INT NOT NULL REFERENCES asset_repairs(id) ON DELETE CASCADE,
  from_stage VARCHAR(20),
  to_stage VARCHAR(20) NOT NULL,
  note TEXT,
  changes JSONB,
  created_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_asset_repair_events_repair ON asset_repair_events (repair_id, id);
