-- Faulty & Repairs: the Asset Management Team and Location SPOCs set an asset's condition
-- (Available, Faulty, Under Repair, Repaired, Scrapped) with remarks; each change is recorded and
-- the asset's stock status follows at once. Faulty, Under Repair and Repaired laptops never go to new
-- joinees; the in-house AI scores health, predicts faults, advises repair or scrap, tags fault
-- remarks and answers plain-English questions (src/ai/repairs/). Additive only.
-- Undo with:  node bin/hams-cli.js migrate:rollback repairs.sql

-- The current condition of each asset that has one (no row = available, or as its stock status says).
CREATE TABLE IF NOT EXISTS asset_conditions (
  asset_id INT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL CHECK (status IN ('available', 'faulty', 'under_repair', 'repaired', 'scrapped')),
  since TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fault_category VARCHAR(20),              -- of the current or last fault
  faults INT NOT NULL DEFAULT 0,
  repairs INT NOT NULL DEFAULT 0,
  last_fault_at TIMESTAMP,
  last_repair_at TIMESTAMP,
  advice JSONB,                            -- AI: repair or scrap, for the current fault
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_asset_conditions_status ON asset_conditions (status);

-- Every change: who, when, where, why; the AI's fault tag and advice at the time.
CREATE TABLE IF NOT EXISTS asset_condition_events (
  id SERIAL PRIMARY KEY,
  asset_id INT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  from_status VARCHAR(20),
  to_status VARCHAR(20) NOT NULL,
  remarks TEXT,
  fault_category VARCHAR(20),
  tag_source VARCHAR(10),                  -- 'ai' (auto-tagged) or 'user' (chosen or corrected)
  tag_confidence NUMERIC(5,2),
  site VARCHAR(60),
  location_id INT REFERENCES locations(id) ON DELETE SET NULL,
  repair_cost NUMERIC(12,2),
  vendor VARCHAR(150),
  advice JSONB,
  source VARCHAR(20) NOT NULL DEFAULT 'manual',   -- manual | checkin
  updated_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_asset_condition_events_asset ON asset_condition_events (asset_id, created_at);
CREATE INDEX IF NOT EXISTS idx_asset_condition_events_created ON asset_condition_events (created_at);

-- Stock statuses for the new conditions (Under Repair uses the existing "In Repair").
INSERT INTO status_labels (name, type, color, is_default) VALUES
('Faulty', 'undeployable', '#ef4444', FALSE),
('Repaired', 'deployable', '#14b8a6', FALSE),
('Scrapped', 'archived', '#52525b', FALSE)
ON CONFLICT (name) DO NOTHING;

-- Feature switch (Settings > Feature Modules): on.
INSERT INTO modules (name, label, icon, description, is_active) VALUES
('repairs', 'Faulty & Repairs', 'wrench', 'Faulty and repair tracking: asset condition with history, health scores, fault predictions, repair-or-scrap advice; only healthy laptops go to new joinees.', TRUE)
ON CONFLICT (name) DO NOTHING;

-- view: the dashboard and histories; update: set an asset's condition (Location SPOCs: at their sites);
-- manage: everything, at every site of the user's role.
INSERT INTO permissions (module_id, module, action, name) VALUES
((SELECT id FROM modules WHERE name = 'repairs'), 'repairs', 'view', 'repairs.view'),
((SELECT id FROM modules WHERE name = 'repairs'), 'repairs', 'update', 'repairs.update'),
((SELECT id FROM modules WHERE name = 'repairs'), 'repairs', 'manage', 'repairs.manage')
ON CONFLICT (name) DO NOTHING;

-- Fresh databases get these grants from seed.sql (roles are seeded after migrate).
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.module = 'repairs'
 WHERE r.name IN ('super_admin', 'it_admin', 'asset_manager')
    OR (r.name = 'location_spoc' AND p.action IN ('view', 'update'))
ON CONFLICT DO NOTHING;
