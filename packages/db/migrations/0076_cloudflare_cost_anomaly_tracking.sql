ALTER TABLE cost_anomaly_notification_settings ADD COLUMN cloudflare_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency)
  WHERE resolved_at IS NULL AND metric_id <> 'oci.daily_cost' AND metric_id <> 'cloudflare.daily_billed_usage_cost';
CREATE UNIQUE INDEX cloudflare_cost_anomaly_active_account
  ON cost_anomaly_incidents(billing_account_key,currency)
  WHERE resolved_at IS NULL AND metric_id = 'cloudflare.daily_billed_usage_cost';

-- The consumed date belongs to the verified billing account across connection changes.
CREATE TABLE cloudflare_cost_anomaly_assessed_days (
  billing_account_key TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  last_assessed_day TEXT NOT NULL,
  PRIMARY KEY (billing_account_key,currency)
) WITHOUT ROWID;

CREATE TRIGGER record_cloudflare_cost_anomaly_assessed_day AFTER UPDATE OF last_assessed_day ON cost_anomaly_progress
WHEN NEW.metric_id = 'cloudflare.daily_billed_usage_cost' AND NEW.last_assessed_billing_account_key IS NOT NULL
BEGIN
  INSERT INTO cloudflare_cost_anomaly_assessed_days(billing_account_key,currency,last_assessed_day)
  VALUES(NEW.last_assessed_billing_account_key,NEW.currency,NEW.last_assessed_day)
  ON CONFLICT(billing_account_key,currency) DO UPDATE SET last_assessed_day=excluded.last_assessed_day
    WHERE last_assessed_day < excluded.last_assessed_day;
END;

CREATE TRIGGER change_cloudflare_cost_anomaly_selection
AFTER UPDATE OF cloudflare_connection_id ON cost_anomaly_notification_settings
WHEN OLD.cloudflare_connection_id IS NOT NEW.cloudflare_connection_id
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL,
    last_assessed_billing_account_key=NULL
    WHERE connection_id=OLD.cloudflare_connection_id AND metric_id='cloudflare.daily_billed_usage_cost';
  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents
    WHERE metric_id='cloudflare.daily_billed_usage_cost' AND connection_id=OLD.cloudflare_connection_id
  );
END;
