CREATE TABLE issued_forecast_samples (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  forecast_date TEXT NOT NULL CHECK (length(forecast_date)=10 AND forecast_date IS date(forecast_date,'+0 days')),
  currency TEXT NOT NULL CHECK (currency IN ('USD','CNY')),
  source TEXT NOT NULL CHECK (source IN ('openrouter','moonshot') AND (source<>'openrouter' OR currency='USD')),
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key)=64 AND billing_account_key NOT GLOB '*[^0-9a-f]*'),
  captured_at TEXT NOT NULL,
  observed_days INTEGER NOT NULL CHECK (observed_days BETWEEN 3 AND 30),
  daily_amount TEXT NOT NULL CHECK (length(daily_amount) BETWEEN 1 AND 512),
  month_end_amount TEXT NOT NULL CHECK (length(month_end_amount) BETWEEN 1 AND 512),
  model_version INTEGER NOT NULL DEFAULT 1 CHECK (model_version=1),
  PRIMARY KEY (connection_id,forecast_date,currency)
) WITHOUT ROWID;

CREATE TRIGGER expire_issued_forecast_samples AFTER INSERT ON issued_forecast_samples
BEGIN
  DELETE FROM issued_forecast_samples WHERE connection_id=NEW.connection_id
    AND forecast_date<date(NEW.forecast_date,'start of month','-1 month');
END;

CREATE TABLE moonshot_forecast_payers (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key)=64 AND billing_account_key NOT GLOB '*[^0-9a-f]*'),
  currency TEXT NOT NULL CHECK (currency IN ('USD','CNY')),
  observed_at TEXT NOT NULL
) WITHOUT ROWID;
