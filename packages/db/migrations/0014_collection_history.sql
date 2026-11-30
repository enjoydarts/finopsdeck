ALTER TABLE connections ADD COLUMN collection_sources TEXT;
ALTER TABLE observations ADD COLUMN reported_date TEXT;
ALTER TABLE metric_current ADD COLUMN reported_date TEXT;

CREATE TABLE connection_backfills (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  next_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'canceled')),
  last_error TEXT
);
