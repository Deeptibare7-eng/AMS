-- Undo ai_invoice_details.sql. The assets and procurement records created from invoices stay (they
-- are ordinary records); only the invoice details and the AI usage log go.
DROP TABLE IF EXISTS invoice_details;
DROP TABLE IF EXISTS ai_usage_log;
DELETE FROM migrations WHERE migration = 'ai_invoice_details.sql';
