-- Explicit invoice voids outlive the connection that observed them.
CREATE TABLE posthog_void_invoices (
  billing_account_key TEXT NOT NULL,
  invoice_resource_id TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  PRIMARY KEY (billing_account_key, invoice_resource_id)
) WITHOUT ROWID, STRICT;
