-- Asset Planning snapshots: the plan saved each month (or on demand) so changes can be compared.
-- Idempotent; safe to re-run.
CREATE TABLE IF NOT EXISTS planning_snapshots (
    id SERIAL PRIMARY KEY,
    month_key VARCHAR(7) NOT NULL,
    kind VARCHAR(10) NOT NULL DEFAULT 'manual' CHECK (kind IN ('auto', 'manual')),
    label VARCHAR(120),
    period_label VARCHAR(120),
    data JSONB NOT NULL,
    created_by INT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_planning_snapshots_auto_month ON planning_snapshots(month_key) WHERE kind = 'auto';
CREATE INDEX IF NOT EXISTS idx_planning_snapshots_created ON planning_snapshots(created_at DESC);
