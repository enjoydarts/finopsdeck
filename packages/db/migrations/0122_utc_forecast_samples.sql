CREATE TABLE utc_forecast_samples (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  forecast_date TEXT NOT NULL CHECK (length(forecast_date)=10 AND forecast_date IS date(forecast_date,'+0 days')),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  source TEXT NOT NULL CHECK (source IN ('cloudflare_metered','github_personal_metered','github_organization_metered')),
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key)=64),
  captured_at TEXT NOT NULL,
  observed_days INTEGER NOT NULL CHECK (observed_days BETWEEN 3 AND 30),
  daily_amount TEXT NOT NULL CHECK (length(daily_amount) BETWEEN 1 AND 512),
  month_end_amount TEXT NOT NULL CHECK (length(month_end_amount) BETWEEN 1 AND 512),
  model_version INTEGER NOT NULL DEFAULT 1 CHECK (model_version=1),
  PRIMARY KEY (connection_id,forecast_date,currency)
) WITHOUT ROWID;

CREATE TRIGGER expire_utc_forecast_samples AFTER INSERT ON utc_forecast_samples
BEGIN
  DELETE FROM utc_forecast_samples WHERE connection_id=NEW.connection_id
    AND forecast_date<date(NEW.forecast_date,'start of month','-1 month');
END;
