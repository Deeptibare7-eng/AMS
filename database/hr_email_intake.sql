-- HR Email Upload (New Joinees): HR joining emails waiting to be verified. Idempotent.
--
-- Every email lands here first — today an uploaded Outlook .msg (source 'msg_upload'), later a
-- direct Outlook integration (source 'outlook') — with the joinee details read out of it
-- (extracted). A person verifies / corrects them and saves, which adds the joinees through the
-- normal New Joinee import writer; the email is then 'saved' (or 'discarded').
-- body_text is kept only while the email awaits verification (shown next to the extracted
-- details) and is cleared once it is saved or discarded.
CREATE TABLE IF NOT EXISTS hr_email_intake (
    id SERIAL PRIMARY KEY,
    source VARCHAR(20) NOT NULL DEFAULT 'msg_upload',
    message_id VARCHAR(500),
    subject VARCHAR(500),
    from_name VARCHAR(255),
    from_email VARCHAR(255),
    received_at TIMESTAMPTZ,
    file_name VARCHAR(255),
    attachments JSONB NOT NULL DEFAULT '[]',
    status VARCHAR(12) NOT NULL DEFAULT 'review' CHECK (status IN ('review', 'saving', 'saved', 'discarded')),
    extracted JSONB NOT NULL DEFAULT '[]',
    body_text TEXT,
    result JSONB,
    created_by INT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    processed_by INT REFERENCES users(id) ON DELETE SET NULL,
    processed_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_email_intake_status ON hr_email_intake (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hr_email_intake_message ON hr_email_intake (message_id) WHERE message_id IS NOT NULL;
