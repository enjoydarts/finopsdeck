CREATE TABLE aws_focus_batches (
  id TEXT PRIMARY KEY NOT NULL,
  export_arn TEXT NOT NULL,
  billing_month TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  data_version TEXT NOT NULL CHECK (data_version = '1.2'),
  created_at TEXT NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 0 AND 1000),
  source_hash TEXT NOT NULL,
  source_manifest TEXT,
  source_parts TEXT CHECK (source_parts IS NULL OR json_valid(source_parts)),
  report TEXT CHECK (report IS NULL OR json_valid(report)),
  undone_at TEXT CHECK (undone_at >= created_at),
  CHECK ((undone_at IS NULL AND source_manifest IS NOT NULL AND source_parts IS NOT NULL AND report IS NOT NULL)
    OR (undone_at IS NOT NULL AND source_manifest IS NULL AND source_parts IS NULL AND report IS NULL)),
  -- The identity survives undo so even an old sealed preview cannot restore erased receipts.
  UNIQUE (export_arn,billing_month,execution_id)
);
CREATE INDEX aws_focus_history ON aws_focus_batches(created_at DESC,id DESC);
