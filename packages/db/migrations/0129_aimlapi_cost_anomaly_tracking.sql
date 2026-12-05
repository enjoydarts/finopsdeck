ALTER TABLE cost_anomaly_notification_settings ADD COLUMN aimlapi_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

-- The opening keeps the exact verified dates, amounts and source scope used for that decision.
ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_opening_evidence TEXT CHECK (
  aimlapi_opening_evidence IS NULL OR (metric_id='aimlapi.daily_reported_model_cost' AND currency='USD'
    AND billing_account_key IS NOT NULL AND json_type(aimlapi_opening_evidence)='array')
);
CREATE TRIGGER immutable_aimlapi_cost_anomaly_opening BEFORE UPDATE OF aimlapi_opening_evidence ON cost_anomaly_incidents
WHEN OLD.aimlapi_opening_evidence IS NOT NEW.aimlapi_opening_evidence
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency,
  CASE WHEN github_product_id IS NOT NULL OR metric_id IN ('vercel.daily_billed_cost','aimlapi.daily_reported_model_cost')
    THEN billing_account_key ELSE '' END)
  WHERE resolved_at IS NULL AND metric_id NOT IN (
    'oci.daily_cost','cloudflare.daily_billed_usage_cost','moonshot.daily_billed_fee','github.daily_metered_cost'
  ) AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL;
CREATE UNIQUE INDEX aimlapi_cost_anomaly_active_account ON cost_anomaly_incidents(billing_account_key,currency)
  WHERE resolved_at IS NULL AND metric_id='aimlapi.daily_reported_model_cost';

CREATE TABLE aimlapi_cost_anomaly_assessed_days (
  billing_account_key TEXT PRIMARY KEY,
  last_assessed_day TEXT NOT NULL
) WITHOUT ROWID;

-- Only the consumption of this pending payer's exact day advances its shared watermark.
CREATE TRIGGER record_aimlapi_cost_anomaly_assessed_day AFTER UPDATE OF last_assessed_day ON cost_anomaly_progress
WHEN NEW.metric_id='aimlapi.daily_reported_model_cost' AND NEW.currency='USD'
  AND OLD.pending_day=NEW.last_assessed_day AND OLD.pending_generation=NEW.last_assessed_generation
  AND OLD.pending_billing_account_key=NEW.last_assessed_billing_account_key AND NEW.pending_day IS NULL
BEGIN
  INSERT INTO aimlapi_cost_anomaly_assessed_days(billing_account_key,last_assessed_day)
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
  AND (NEW.metric_id<>'aimlapi.daily_reported_model_cost'
    OR NEW.connection_id=(SELECT aimlapi_connection_id FROM cost_anomaly_notification_settings WHERE id=1))
BEGIN
  INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
    SELECT n.kind,NEW.id,a.locale,a.time_zone,COALESCE(unixepoch(NEW.opened_at),unixepoch())*1000
    FROM notification_channels n CROSS JOIN admin a WHERE n.enabled=1 AND a.id=1;
END;

CREATE TRIGGER change_aimlapi_cost_anomaly_selection
AFTER UPDATE OF aimlapi_connection_id ON cost_anomaly_notification_settings
WHEN OLD.aimlapi_connection_id IS NOT NEW.aimlapi_connection_id AND OLD.aimlapi_connection_id IS NOT NULL
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL
    WHERE connection_id=OLD.aimlapi_connection_id AND metric_id='aimlapi.daily_reported_model_cost';

  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents
    WHERE connection_id=OLD.aimlapi_connection_id AND metric_id='aimlapi.daily_reported_model_cost'
  );
END;
