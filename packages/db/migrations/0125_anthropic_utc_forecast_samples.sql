CREATE TABLE anthropic_utc_forecast_samples (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  forecast_date TEXT NOT NULL CHECK (length(forecast_date)=10 AND forecast_date IS date(forecast_date,'+0 days')),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  source TEXT NOT NULL CHECK (source IN ('cloudflare_metered','github_personal_metered','github_organization_metered',
    'openai_organization_cost','oci_cost_analysis','anthropic_organization_analytics')),
  billing_account_key TEXT NOT NULL CHECK (length(billing_account_key)=64),
  captured_at TEXT NOT NULL,
  observed_days INTEGER NOT NULL CHECK (observed_days BETWEEN 3 AND 30),
  daily_amount TEXT NOT NULL CHECK (length(daily_amount) BETWEEN 1 AND 512),
  month_end_amount TEXT NOT NULL CHECK (length(month_end_amount) BETWEEN 1 AND 512),
  model_version INTEGER NOT NULL DEFAULT 1 CHECK (model_version=1),
  training_observed_at TEXT,
  CHECK (source NOT IN ('openai_organization_cost','anthropic_organization_analytics') OR (training_observed_at IS NOT NULL AND training_observed_at<=captured_at)),
  PRIMARY KEY (connection_id,forecast_date,currency)
) WITHOUT ROWID;

INSERT INTO anthropic_utc_forecast_samples(connection_id,forecast_date,currency,source,billing_account_key,
  captured_at,observed_days,daily_amount,month_end_amount,model_version,training_observed_at)
SELECT connection_id,forecast_date,currency,source,billing_account_key,captured_at,observed_days,
  daily_amount,month_end_amount,model_version,training_observed_at FROM utc_forecast_samples;

DROP TABLE utc_forecast_samples;
ALTER TABLE anthropic_utc_forecast_samples RENAME TO utc_forecast_samples;

CREATE TRIGGER expire_utc_forecast_samples AFTER INSERT ON utc_forecast_samples
BEGIN
  DELETE FROM utc_forecast_samples WHERE connection_id=NEW.connection_id
    AND forecast_date<date(NEW.forecast_date,'start of month','-1 month');
END;

CREATE INDEX anthropic_forecast_cost_by_day ON cost_records(connection_id,charge_period_start,source_revision,observed_at)
  WHERE metric_id='anthropic.daily_cost' AND scope='account' AND grain='daily' AND resource_id IS NULL;
