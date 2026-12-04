CREATE TABLE vercel_usage_batches (
  id TEXT PRIMARY KEY NOT NULL,
  scope_id TEXT NOT NULL,
  context_name TEXT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  cost_unit TEXT NOT NULL CHECK (cost_unit IN ('USD','managed_infrastructure_units')),
  gross_cost TEXT,
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 0 AND 600),
  saved_at TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  source TEXT CHECK (source IS NULL OR length(CAST(source AS BLOB)) <= 131072),
  report TEXT CHECK (report IS NULL OR (json_valid(report) AND length(CAST(report AS BLOB)) <= 262144)),
  undone_at TEXT CHECK (undone_at >= saved_at),
  CHECK ((undone_at IS NULL AND source IS NOT NULL AND report IS NOT NULL AND context_name IS NOT NULL AND gross_cost IS NOT NULL)
    OR (undone_at IS NOT NULL AND source IS NULL AND report IS NULL AND context_name IS NULL AND gross_cost IS NULL)),
  UNIQUE (scope_id,source_hash)
);
CREATE INDEX vercel_usage_history ON vercel_usage_batches(saved_at DESC,id DESC);
