CREATE TABLE gcp_billing_scopes (
  account_id TEXT NOT NULL,
  invoice_month TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (account_id,invoice_month)
);

CREATE TABLE gcp_billing_batches (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  invoice_month TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 1000),
  source_hash TEXT NOT NULL,
  semantic_hash TEXT NOT NULL,
  source_parts TEXT CHECK (source_parts IS NULL OR json_valid(source_parts)),
  report TEXT CHECK (report IS NULL OR json_valid(report)),
  undone_at TEXT CHECK (undone_at >= created_at),
  CHECK ((undone_at IS NULL AND source_parts IS NOT NULL AND report IS NOT NULL)
    OR (undone_at IS NOT NULL AND source_parts IS NULL AND report IS NULL))
);
CREATE INDEX gcp_billing_history ON gcp_billing_batches(created_at DESC,id DESC);
CREATE UNIQUE INDEX gcp_billing_current ON gcp_billing_batches(account_id,invoice_month,captured_at DESC)
  WHERE undone_at IS NULL;
-- Undo retains the identity of a capture even after removing every archived file and row.
CREATE INDEX gcp_billing_capture ON gcp_billing_batches(account_id,invoice_month,captured_at,semantic_hash);

CREATE TRIGGER advance_gcp_billing_scope AFTER INSERT ON gcp_billing_batches
BEGIN
  INSERT INTO gcp_billing_scopes(account_id,invoice_month,revision) VALUES (NEW.account_id,NEW.invoice_month,1)
    ON CONFLICT(account_id,invoice_month) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER invalidate_gcp_billing_previews AFTER UPDATE OF undone_at ON gcp_billing_batches
WHEN OLD.undone_at IS NULL AND NEW.undone_at IS NOT NULL
BEGIN
  UPDATE gcp_billing_scopes SET revision=revision+1
    WHERE account_id=NEW.account_id AND invoice_month=NEW.invoice_month;
END;
