ALTER TABLE cost_anomaly_notification_settings ADD COLUMN vercel_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency,
  CASE WHEN github_product_id IS NOT NULL OR metric_id='vercel.daily_billed_cost' THEN billing_account_key ELSE '' END)
  WHERE resolved_at IS NULL AND metric_id NOT IN (
    'oci.daily_cost','cloudflare.daily_billed_usage_cost','moonshot.daily_billed_fee','github.daily_metered_cost'
  ) AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL;
CREATE UNIQUE INDEX vercel_cost_anomaly_active_account ON cost_anomaly_incidents(billing_account_key,currency)
  WHERE resolved_at IS NULL AND metric_id='vercel.daily_billed_cost';

-- The same payer can be reconnected under another credential. Its consumed day still applies.
CREATE TABLE vercel_cost_anomaly_assessed_days (
  billing_account_key TEXT PRIMARY KEY,
  last_assessed_day TEXT NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER record_vercel_cost_anomaly_assessed_day AFTER UPDATE OF last_assessed_day ON cost_anomaly_progress
WHEN NEW.metric_id='vercel.daily_billed_cost' AND NEW.currency='USD'
  AND NEW.last_assessed_billing_account_key IS NOT NULL AND NEW.last_assessed_day IS NOT NULL
BEGIN
  INSERT INTO vercel_cost_anomaly_assessed_days(billing_account_key,last_assessed_day)
  VALUES (NEW.last_assessed_billing_account_key,NEW.last_assessed_day)
  ON CONFLICT(billing_account_key) DO UPDATE SET last_assessed_day=excluded.last_assessed_day
    WHERE last_assessed_day<excluded.last_assessed_day;
END;

DROP TRIGGER enqueue_cost_anomaly;
CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.cloudflare_product_label IS NULL AND NEW.cloudflare_zone_id IS NULL AND NEW.openrouter_group_kind IS NULL
  AND NEW.github_product_id IS NULL AND NEW.resolved_at IS NULL
  AND (SELECT enabled FROM cost_anomaly_notification_settings WHERE id=1)=1
  AND (NEW.metric_id<>'vercel.daily_billed_cost'
    OR NEW.connection_id=(SELECT vercel_connection_id FROM cost_anomaly_notification_settings WHERE id=1))
BEGIN
  INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
    SELECT n.kind,NEW.id,a.locale,a.time_zone,COALESCE(unixepoch(NEW.opened_at),unixepoch())*1000
    FROM notification_channels n CROSS JOIN admin a WHERE n.enabled=1 AND a.id=1;
END;

CREATE TRIGGER change_vercel_cost_anomaly_selection
AFTER UPDATE OF vercel_connection_id ON cost_anomaly_notification_settings
WHEN OLD.vercel_connection_id IS NOT NEW.vercel_connection_id AND OLD.vercel_connection_id IS NOT NULL
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL,
    last_assessed_billing_account_key=NULL
    WHERE connection_id=OLD.vercel_connection_id AND metric_id='vercel.daily_billed_cost';

  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents
    WHERE connection_id=OLD.vercel_connection_id AND metric_id='vercel.daily_billed_cost'
  );
END;
