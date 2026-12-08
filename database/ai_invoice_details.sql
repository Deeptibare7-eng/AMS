-- AI Phase 1: invoice details for every invoice saved to the inventory, and one log line for every
-- AI call (all of them go through src/ai/aiService.js). Additive only: two new tables, nothing
-- existing is changed. Safe to run again.
-- Undo with:  node bin/hams-cli.js migrate:rollback ai_invoice_details.sql

-- One row per saved invoice. It adds to the existing procurement record (procurement_records keeps
-- PO, invoice number, vendor, date, total and file); the assets created link to that record through
-- the existing assets.procurement_id, so no asset column is added.
CREATE TABLE IF NOT EXISTS invoice_details (
  id SERIAL PRIMARY KEY,
  procurement_id INT NOT NULL REFERENCES procurement_records(id) ON DELETE CASCADE,
  extraction_id INT NULL REFERENCES ai_doc_extractions(id) ON DELETE SET NULL,  -- NULL: typed in by hand
  invoice_index INT NOT NULL DEFAULT 0,                 -- which invoice in the file (a PDF can hold several)
  invoice_number VARCHAR(100),
  vendor_name VARCHAR(150),
  supplier_id INT NULL REFERENCES suppliers(id) ON DELETE SET NULL,
  invoice_date DATE,
  po_number VARCHAR(100),
  order_number VARCHAR(100),
  location_id INT NULL REFERENCES locations(id) ON DELETE SET NULL,   -- where the laptops were bought for
  currency VARCHAR(3),
  subtotal NUMERIC(14,2),
  tax_total NUMERIC(14,2),
  grand_total NUMERIC(14,2),
  units INT NOT NULL DEFAULT 0,                         -- assets created
  tags_pending INT NOT NULL DEFAULT 0,                  -- of those, saved without a service tag
  file_path VARCHAR(500),
  raw_json JSONB,                                       -- what the AI read, before the person's corrections
  source VARCHAR(10) NOT NULL DEFAULT 'ai',             -- ai | manual
  uploaded_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  saved_by INT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_details_procurement ON invoice_details (procurement_id);
CREATE INDEX IF NOT EXISTS idx_invoice_details_number ON invoice_details (lower(invoice_number));

-- Every AI call: which feature, the model, whether it worked, tokens, cost and time. Never the key,
-- never the document or the prompt.
CREATE TABLE IF NOT EXISTS ai_usage_log (
  id SERIAL PRIMARY KEY,
  feature VARCHAR(30) NOT NULL,                         -- invoice | recycle | joinee | repair | assistant | insights | alerts | settings
  model VARCHAR(60),
  ok BOOLEAN NOT NULL,
  error_code VARCHAR(30),
  error_message VARCHAR(300),
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cache_read_tokens INT NOT NULL DEFAULT 0,
  cache_write_tokens INT NOT NULL DEFAULT 0,
  cost_usd NUMERIC(10,4) NOT NULL DEFAULT 0,
  duration_ms INT,
  user_id INT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_log_created ON ai_usage_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_log_feature ON ai_usage_log (feature, created_at DESC);
