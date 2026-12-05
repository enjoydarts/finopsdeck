CREATE TABLE aimlapi_wallet_forecast_receipts (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key)=64 AND billing_account_key NOT GLOB '*[^0-9a-f]*'),
  observed_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  posting_date TEXT NOT NULL CHECK (length(posting_date)=10 AND posting_date IS date(posting_date,'+0 days')),
  debit_observed_at TEXT,
  auto_top_up_enabled INTEGER CHECK (auto_top_up_enabled IN (0,1)),
  CHECK (observed_at<=collected_at AND (debit_observed_at IS NULL OR debit_observed_at<=collected_at))
) WITHOUT ROWID;

CREATE INDEX aimlapi_wallet_forecast_receipts_payer ON aimlapi_wallet_forecast_receipts(
  billing_account_key,observed_at DESC,collected_at DESC,connection_id
);

CREATE INDEX aimlapi_wallet_forecast_charges_by_payer_day ON cost_records(billing_account_key,reported_date,observed_at DESC)
  WHERE metric_id='aimlapi.daily_reported_model_cost' AND scope='account' AND grain='daily' AND resource_id IS NULL;
