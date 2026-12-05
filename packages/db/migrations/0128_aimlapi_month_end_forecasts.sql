CREATE INDEX connections_aimlapi_forecast_scope ON connections(id) WHERE provider_id='aimlapi' AND status<>'paused';

CREATE TABLE aimlapi_model_cost_days (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key)=64 AND billing_account_key NOT GLOB '*[^0-9a-f]*'),
  posting_date TEXT NOT NULL CHECK (length(posting_date)=10 AND posting_date IS date(posting_date,'+0 days')),
  observed_at TEXT NOT NULL,
  amount TEXT CHECK (length(amount) BETWEEN 1 AND 228),
  PRIMARY KEY (connection_id,billing_account_key,posting_date)
) WITHOUT ROWID;

CREATE INDEX aimlapi_model_cost_days_payer_day ON aimlapi_model_cost_days(billing_account_key,posting_date,observed_at DESC);

CREATE TABLE aimlapi_month_end_forecasts (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key)=64 AND billing_account_key NOT GLOB '*[^0-9a-f]*'),
  forecast_date TEXT NOT NULL CHECK (length(forecast_date)=10 AND forecast_date IS date(forecast_date,'+0 days')),
  captured_at TEXT NOT NULL,
  observed_days INTEGER NOT NULL CHECK (observed_days BETWEEN 3 AND 30),
  daily_amount TEXT NOT NULL CHECK (length(daily_amount) BETWEEN 1 AND 512),
  month_end_amount TEXT NOT NULL CHECK (length(month_end_amount) BETWEEN 1 AND 512),
  PRIMARY KEY (connection_id,forecast_date)
) WITHOUT ROWID;
