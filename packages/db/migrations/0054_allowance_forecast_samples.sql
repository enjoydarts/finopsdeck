CREATE TABLE allowance_forecast_samples (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  metric_id TEXT NOT NULL CHECK (metric_id IN ('turso.organization_rows_read', 'turso.organization_rows_written')),
  sample_day TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  plan_signature TEXT NOT NULL CHECK (json_valid(plan_signature)),
  generation INTEGER NOT NULL,
  window_start TEXT NOT NULL,
  sequence_start TEXT NOT NULL,
  used TEXT NOT NULL,
  PRIMARY KEY (connection_id, metric_id, sample_day)
);

CREATE TRIGGER trim_allowance_forecast_samples AFTER INSERT ON allowance_forecast_samples
BEGIN
  DELETE FROM allowance_forecast_samples
  WHERE connection_id = NEW.connection_id AND metric_id = NEW.metric_id
    AND sample_day < date(NEW.sample_day, '-8 days');
END;
