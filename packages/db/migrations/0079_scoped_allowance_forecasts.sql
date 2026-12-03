-- Keep the Turso primary key and write contract usable by the preceding Worker version.
DROP TRIGGER trim_allowance_forecast_samples;
ALTER TABLE allowance_forecast_samples RENAME TO previous_allowance_forecast_samples;
CREATE TABLE allowance_forecast_samples (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  metric_id TEXT NOT NULL CHECK (metric_id IN (
    'turso.organization_rows_read', 'turso.organization_rows_written', 'turso.organization_bytes_synced'
  )),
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
INSERT INTO allowance_forecast_samples SELECT * FROM previous_allowance_forecast_samples;
DROP TABLE previous_allowance_forecast_samples;

CREATE TRIGGER trim_allowance_forecast_samples AFTER INSERT ON allowance_forecast_samples
BEGIN
  DELETE FROM allowance_forecast_samples
  WHERE connection_id = NEW.connection_id AND metric_id = NEW.metric_id
    AND sample_day < date(NEW.sample_day, '-8 days');
END;

CREATE TABLE scoped_allowance_forecast_samples (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  metric_id TEXT NOT NULL CHECK (metric_id IN ('resend.monthly_emails', 'hostinger.reach_emails_used')),
  sample_day TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  plan_signature TEXT NOT NULL CHECK (json_valid(plan_signature)),
  generation INTEGER NOT NULL,
  window_start TEXT NOT NULL,
  sequence_start TEXT NOT NULL,
  used TEXT NOT NULL,
  PRIMARY KEY (connection_id, metric_id, scope_id, sample_day)
) WITHOUT ROWID;

-- Collecting any eligible scope purges stale samples from retired orders on that connection too.
CREATE INDEX scoped_allowance_retention ON scoped_allowance_forecast_samples(connection_id,sample_day);
CREATE TRIGGER trim_scoped_allowance_forecasts AFTER INSERT ON scoped_allowance_forecast_samples
BEGIN
  DELETE FROM scoped_allowance_forecast_samples
  WHERE connection_id=NEW.connection_id AND sample_day<date(NEW.sample_day,'-8 days');
END;

CREATE INDEX forecast_monthly_quota_candidates ON quota_windows(connection_id,metric_key,window_start,scope_id)
WHERE kind='included' AND window_type='calendar' AND window_cadence='month' AND origin='provider'
  AND metric_key IN ('turso.organization_rows_read','turso.organization_rows_written','turso.organization_bytes_synced',
    'resend.monthly_emails','hostinger.reach_emails_used');
CREATE INDEX forecast_monthly_quota_series ON quota_windows(connection_id,metric_key,scope,scope_id,observed_at)
WHERE kind='included' AND window_type='calendar' AND window_cadence='month' AND origin='provider'
  AND metric_key IN ('turso.organization_rows_read','turso.organization_rows_written','turso.organization_bytes_synced',
    'resend.monthly_emails','hostinger.reach_emails_used');
