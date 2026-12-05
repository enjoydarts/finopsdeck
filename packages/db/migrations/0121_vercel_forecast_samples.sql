-- Historical charge revisions cannot establish what a forecast knew at issuance.
CREATE TABLE vercel_forecast_samples (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  forecast_date TEXT NOT NULL,
  period_start TEXT NOT NULL CHECK (period_start = substr(forecast_date,1,7) || '-01'),
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key) = 64),
  captured_at TEXT NOT NULL,
  observed_days INTEGER NOT NULL CHECK (observed_days BETWEEN 3 AND 30),
  daily_amount TEXT NOT NULL,
  month_end_amount TEXT NOT NULL,
  model_version INTEGER NOT NULL CHECK (model_version = 1),
  PRIMARY KEY (connection_id,forecast_date)
) WITHOUT ROWID;

-- The primary key bounds cleanup to this connection and excludes both retained months.
CREATE TRIGGER expire_vercel_forecast_samples AFTER INSERT ON vercel_forecast_samples
BEGIN
  DELETE FROM vercel_forecast_samples
  WHERE connection_id = NEW.connection_id AND forecast_date < date(NEW.period_start,'-1 month');
END;
