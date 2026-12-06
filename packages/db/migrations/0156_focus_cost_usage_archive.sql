CREATE TABLE focus_cost_usage_scopes (
  scope_key TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1)
);

CREATE TABLE focus_cost_usage_batches (
  id TEXT PRIMARY KEY NOT NULL,
  scope_key TEXT NOT NULL,
  dataset_version TEXT NOT NULL CHECK (dataset_version = '1.3'),
  issuer TEXT NOT NULL,
  account_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL CHECK (period_end > period_start),
  delivered_at TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (created_at >= delivered_at),
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 250),
  column_count INTEGER NOT NULL CHECK (column_count BETWEEN 1 AND 80),
  source_bytes INTEGER NOT NULL CHECK (source_bytes BETWEEN 1 AND 131072),
  source_hash TEXT NOT NULL,
  semantic_hash TEXT NOT NULL,
  csv_safe INTEGER NOT NULL CHECK (csv_safe IN (0,1)),
  validation_revision TEXT NOT NULL,
  applicability TEXT CHECK (applicability IS NULL OR json_valid(applicability)),
  source_csv TEXT,
  report TEXT CHECK (report IS NULL OR json_valid(report)),
  undone_at TEXT CHECK (undone_at >= created_at),
  CHECK ((undone_at IS NULL AND source_csv IS NOT NULL AND report IS NOT NULL AND applicability IS NOT NULL)
    OR (undone_at IS NOT NULL AND source_csv IS NULL AND report IS NULL AND applicability IS NULL))
);
CREATE INDEX focus_cost_usage_history ON focus_cost_usage_batches(created_at DESC,id DESC);
-- An undone delivery still occupies its timestamp and advances the archive watermark.
CREATE UNIQUE INDEX focus_cost_usage_delivery ON focus_cost_usage_batches(scope_key,delivered_at DESC);
CREATE INDEX focus_cost_usage_active ON focus_cost_usage_batches(scope_key,delivered_at DESC) WHERE undone_at IS NULL;

CREATE TRIGGER advance_focus_cost_usage_scope AFTER INSERT ON focus_cost_usage_batches
BEGIN
  INSERT INTO focus_cost_usage_scopes(scope_key,revision) VALUES (NEW.scope_key,1)
    ON CONFLICT(scope_key) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER invalidate_focus_cost_usage_previews AFTER UPDATE OF undone_at ON focus_cost_usage_batches
WHEN OLD.undone_at IS NULL AND NEW.undone_at IS NOT NULL
BEGIN
  UPDATE focus_cost_usage_scopes SET revision=revision+1 WHERE scope_key=NEW.scope_key;
END;
