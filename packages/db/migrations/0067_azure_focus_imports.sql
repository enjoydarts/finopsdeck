CREATE TABLE azure_focus_scopes (
  scope_key TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1)
);

CREATE TABLE azure_focus_batches (
  id TEXT PRIMARY KEY NOT NULL,
  scope_key TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  run_id TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 0 AND 1000),
  source_hash TEXT NOT NULL,
  semantic_hash TEXT NOT NULL,
  source_manifest TEXT,
  source_parts TEXT CHECK (source_parts IS NULL OR json_valid(source_parts)),
  report TEXT CHECK (report IS NULL OR json_valid(report)),
  undone_at TEXT CHECK (undone_at >= created_at),
  CHECK ((undone_at IS NULL AND source_manifest IS NOT NULL AND source_parts IS NOT NULL AND report IS NOT NULL)
    OR (undone_at IS NOT NULL AND source_manifest IS NULL AND source_parts IS NULL AND report IS NULL))
);
CREATE INDEX azure_focus_history ON azure_focus_batches(created_at DESC,id DESC);
CREATE UNIQUE INDEX azure_focus_delivery ON azure_focus_batches(scope_key,delivered_at DESC) WHERE undone_at IS NULL;
CREATE UNIQUE INDEX azure_focus_run ON azure_focus_batches(scope_key,run_id) WHERE undone_at IS NULL;

CREATE TRIGGER advance_azure_focus_scope AFTER INSERT ON azure_focus_batches
BEGIN
  INSERT INTO azure_focus_scopes(scope_key,revision) VALUES (NEW.scope_key,1)
    ON CONFLICT(scope_key) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER invalidate_azure_focus_previews AFTER UPDATE OF undone_at ON azure_focus_batches
WHEN OLD.undone_at IS NULL AND NEW.undone_at IS NOT NULL
BEGIN
  UPDATE azure_focus_scopes SET revision=revision+1 WHERE scope_key=NEW.scope_key;
END;
