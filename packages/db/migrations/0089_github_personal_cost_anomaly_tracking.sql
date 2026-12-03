ALTER TABLE cost_anomaly_notification_settings ADD COLUMN github_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency)
  WHERE resolved_at IS NULL AND metric_id NOT IN (
    'oci.daily_cost','cloudflare.daily_billed_usage_cost','moonshot.daily_billed_fee','github.daily_metered_cost'
  ) AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL;
CREATE UNIQUE INDEX github_personal_cost_anomaly_active_account ON cost_anomaly_incidents(billing_account_key,currency)
  WHERE resolved_at IS NULL AND metric_id='github.daily_metered_cost';

-- A consumed UTC day follows the verified personal payer across connections.
CREATE TABLE github_personal_cost_anomaly_assessed_days (
  billing_account_key TEXT NOT NULL PRIMARY KEY,
  last_assessed_day TEXT NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER record_github_personal_cost_anomaly_assessed_day
AFTER UPDATE OF last_assessed_day ON cost_anomaly_progress
WHEN NEW.metric_id='github.daily_metered_cost' AND NEW.currency='USD'
  AND NEW.last_assessed_billing_account_key IS NOT NULL AND NEW.last_assessed_day IS NOT NULL
BEGIN
  INSERT INTO github_personal_cost_anomaly_assessed_days(billing_account_key,last_assessed_day)
  VALUES (NEW.last_assessed_billing_account_key,NEW.last_assessed_day)
  ON CONFLICT(billing_account_key) DO UPDATE SET last_assessed_day=excluded.last_assessed_day
    WHERE last_assessed_day < excluded.last_assessed_day;
END;

CREATE TRIGGER change_github_personal_cost_anomaly_selection
AFTER UPDATE OF github_connection_id ON cost_anomaly_notification_settings
WHEN OLD.github_connection_id IS NOT NEW.github_connection_id
BEGIN
  -- Clear the predecessor payer on both credentials so that a reselected key starts a new recovery streak.
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL,
    last_assessed_billing_account_key=NULL
    WHERE connection_id IN (OLD.github_connection_id,NEW.github_connection_id) AND metric_id='github.daily_metered_cost';

  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents
    WHERE metric_id='github.daily_metered_cost' AND connection_id=OLD.github_connection_id
  );
END;
