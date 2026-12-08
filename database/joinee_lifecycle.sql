-- New Joinee approval workflow + asset return / preparation + lifecycle history. Idempotent.
--
-- new_joinees.version     : bumped on every change (agent draft, SPOC edit, approval). Edits and
--                           approvals carry the version the reviewer saw; a stale one is refused, so
--                           an old screen or a double click can never overwrite newer details.
-- new_joinees.draft_source: 'agent' (recommendation) or 'manual' (a person chose it). The agent
--                           never re-drafts a manual draft.
-- details_edited_*        : set when a SPOC/engineer edits the joinee's details in the tool; a
--                           later re-import of the joinee sheet doesn't overwrite those details.
-- approved_snapshot       : exactly what was approved and allocated (the final record).
ALTER TABLE new_joinees ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
ALTER TABLE new_joinees ADD COLUMN IF NOT EXISTS draft_source VARCHAR(10) NOT NULL DEFAULT 'agent';
ALTER TABLE new_joinees ADD COLUMN IF NOT EXISTS details_edited_by INT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE new_joinees ADD COLUMN IF NOT EXISTS details_edited_at TIMESTAMP;
ALTER TABLE new_joinees ADD COLUMN IF NOT EXISTS reviewer_notes VARCHAR(500);
ALTER TABLE new_joinees ADD COLUMN IF NOT EXISTS approved_snapshot JSONB;

-- 'approving' is a short-lived claim while the approval runs, so two approvals can't both proceed.
ALTER TABLE new_joinees DROP CONSTRAINT IF EXISTS new_joinees_allocation_status_check;
ALTER TABLE new_joinees ADD CONSTRAINT new_joinees_allocation_status_check
    CHECK (allocation_status IN ('pending', 'draft', 'approving', 'allocated'));

-- Every change to a joinee record, newest last (who, what changed, at which version).
CREATE TABLE IF NOT EXISTS new_joinee_history (
    id SERIAL PRIMARY KEY,
    joinee_id INT NOT NULL REFERENCES new_joinees(id) ON DELETE CASCADE,
    version INT NOT NULL,
    action VARCHAR(30) NOT NULL,           -- edited | approved | approval_failed | agent_draft
    changes JSONB,
    actor_id INT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_new_joinee_history_joinee ON new_joinee_history (joinee_id, id);

-- Asset lifecycle events the other tables don't already record (employee exit, return to IT for
-- preparation, formatting / preparation done, onboarding approval). Append-only: rows can't be
-- changed or deleted, so the history survives every later update of the asset or its allocation.
-- No foreign keys on purpose: names are stored as written at the time, and a row must outlive a
-- purged asset or a removed user (a SET NULL / CASCADE would be an update/delete of history).
CREATE TABLE IF NOT EXISTS asset_lifecycle_events (
    id SERIAL PRIMARY KEY,
    asset_id INT NOT NULL,
    event_type VARCHAR(40) NOT NULL,
    title VARCHAR(255) NOT NULL,
    detail TEXT,
    holder_user_id INT,
    holder_name VARCHAR(255),
    related_assignment_id INT,
    actor_id INT,
    actor_name VARCHAR(255),
    occurred_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_events_asset ON asset_lifecycle_events (asset_id, occurred_at);

CREATE OR REPLACE FUNCTION asset_lifecycle_events_append_only() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'asset_lifecycle_events is append-only (history is never changed or deleted)';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_asset_lifecycle_events_append_only ON asset_lifecycle_events;
CREATE TRIGGER trg_asset_lifecycle_events_append_only
    BEFORE UPDATE OR DELETE ON asset_lifecycle_events
    FOR EACH ROW EXECUTE FUNCTION asset_lifecycle_events_append_only();

-- Employee exit (offboarding).
ALTER TABLE users ADD COLUMN IF NOT EXISTS exit_date DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS exit_reason VARCHAR(255);

-- Returned devices wait here until IT has formatted / prepared them; only then are they In Stock.
INSERT INTO status_labels (name, type, color)
VALUES ('Pending Preparation', 'pending', '#f59e0b')
ON CONFLICT (name) DO NOTHING;
