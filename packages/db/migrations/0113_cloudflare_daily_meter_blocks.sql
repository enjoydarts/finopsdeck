CREATE TABLE cloudflare_daily_meter_blocks (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  metric_id TEXT NOT NULL,
  reported_date TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, metric_id, reported_date)
) WITHOUT ROWID;
