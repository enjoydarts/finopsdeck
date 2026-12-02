CREATE TABLE invoice_import_batches (
  id TEXT PRIMARY KEY NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('csv','json')),
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 100),
  fingerprint TEXT NOT NULL,
  commit_nonce TEXT NOT NULL,
  created_at TEXT NOT NULL,
  undone_at TEXT CHECK (undone_at >= created_at)
);
CREATE INDEX invoice_import_recent ON invoice_import_batches(created_at DESC,id DESC);

CREATE TABLE invoice_import_items (
  batch_id TEXT NOT NULL REFERENCES invoice_import_batches(id) ON DELETE CASCADE,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  identity_key TEXT NOT NULL UNIQUE,
  issuer TEXT NOT NULL CHECK (issuer <> ''),
  billing_account_id TEXT NOT NULL CHECK (billing_account_id <> ''),
  invoice_id TEXT NOT NULL CHECK (invoice_id <> ''),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  billing_period_start TEXT NOT NULL CHECK (length(billing_period_start) = 10),
  billing_period_end TEXT NOT NULL CHECK (length(billing_period_end) = 10 AND billing_period_end > billing_period_start),
  issued_on TEXT NOT NULL CHECK (length(issued_on) = 10),
  billed_amount TEXT NOT NULL CHECK (length(billed_amount) BETWEEN 1 AND 128),
  PRIMARY KEY (batch_id,row_number)
);
