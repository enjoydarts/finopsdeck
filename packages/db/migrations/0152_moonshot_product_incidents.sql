-- Product monitoring is a separate opt-in on the selected Kimi organization.
ALTER TABLE cost_anomaly_notification_settings ADD COLUMN moonshot_product_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

ALTER TABLE cost_anomaly_incidents ADD COLUMN moonshot_product_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN moonshot_product_label TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN moonshot_product_last_day TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN moonshot_product_last_receipt_at TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN moonshot_product_last_connection_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN moonshot_product_generation INTEGER CHECK (
  (moonshot_product_id IS NULL AND moonshot_product_label IS NULL AND moonshot_product_last_day IS NULL
    AND moonshot_product_last_receipt_at IS NULL AND moonshot_product_last_connection_id IS NULL
    AND moonshot_product_generation IS NULL AND metric_id NOT GLOB 'moonshot.daily_billed_fee/*')
  OR (moonshot_product_id IS NOT NULL AND moonshot_product_id GLOB 'product/?*/?*/?*'
    AND length(moonshot_product_id)-length(replace(moonshot_product_id,'/',''))=3
    AND length(moonshot_product_id)=length(CAST(moonshot_product_id AS BLOB)) AND length(moonshot_product_id)<=1738
    AND moonshot_product_id NOT GLOB '*[^A-Za-z0-9_()%./-]*'
    AND moonshot_product_label IS NOT NULL AND length(CAST(moonshot_product_label AS BLOB)) BETWEEN 1 AND 584
    AND typeof(billing_account_key)='text' AND length(billing_account_key)=64 AND length(CAST(billing_account_key AS BLOB))=64
    AND billing_account_key NOT GLOB '*[^0-9a-f]*' AND currency IN ('USD','CNY')
    AND metric_id='moonshot.daily_billed_fee/' || billing_account_key || '/' || moonshot_product_id
    AND openrouter_group_kind IS NULL AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL
    AND github_product_id IS NULL AND aimlapi_model_id IS NULL AND aimlapi_opening_evidence IS NULL
    AND moonshot_product_last_day IS NOT NULL AND moonshot_product_last_day>=last_anomaly_day
    AND moonshot_product_last_receipt_at IS NOT NULL AND moonshot_product_last_connection_id IS NOT NULL
    AND typeof(moonshot_product_generation)='integer' AND moonshot_product_generation>=0)
);

CREATE UNIQUE INDEX moonshot_product_anomaly_active ON cost_anomaly_incidents(billing_account_key,currency,moonshot_product_id)
  WHERE resolved_at IS NULL AND moonshot_product_id IS NOT NULL;
CREATE INDEX dashboard_open_moonshot_product ON cost_anomaly_incidents(
  moonshot_product_last_connection_id,billing_account_key,currency,moonshot_product_generation,opened_at DESC,id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL AND moonshot_product_id IS NOT NULL;

CREATE TRIGGER immutable_moonshot_product_opening BEFORE UPDATE OF moonshot_product_id,moonshot_product_label ON cost_anomaly_incidents
WHEN OLD.moonshot_product_id IS NOT NEW.moonshot_product_id OR OLD.moonshot_product_label IS NOT NEW.moonshot_product_label
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

DROP VIEW account_cost_anomaly_incident_items;
CREATE VIEW account_cost_anomaly_incident_items AS
  SELECT id,connection_id,CASE WHEN moonshot_product_id IS NOT NULL THEN 'moonshot.daily_billed_fee'
    WHEN aimlapi_model_id IS NOT NULL THEN 'aimlapi.daily_reported_model_cost'
    WHEN github_product_id IS NOT NULL THEN 'github.daily_metered_cost'
    WHEN openrouter_group_kind IS NOT NULL THEN 'openrouter.daily_inference_cost'
    WHEN cloudflare_zone_id IS NOT NULL THEN 'cloudflare.daily_zone_billed_usage_cost' ELSE metric_id END AS metric_id,
    currency,CASE WHEN aimlapi_model_id IS NOT NULL OR openrouter_group_kind='model' OR cloudflare_zone_id IS NOT NULL THEN 'resource'
      WHEN openrouter_group_kind='provider' OR cloudflare_product_label IS NOT NULL OR github_product_id IS NOT NULL OR moonshot_product_id IS NOT NULL
        THEN 'service' ELSE 'account' END AS scope_kind,
    COALESCE(moonshot_product_id,aimlapi_model_id,github_product_id,openrouter_group_id,cloudflare_zone_id,
      CASE WHEN cloudflare_product_label IS NOT NULL THEN metric_id END) AS resource_id,
    COALESCE(moonshot_product_label,aimlapi_model_label,github_product_label,openrouter_group_label,cloudflare_zone_label,cloudflare_product_label) AS resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM cost_anomaly_incidents;

-- Product and model notifications are chosen after all same-day openings are known.
DROP TRIGGER enqueue_cost_anomaly;
CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.cloudflare_product_label IS NULL AND NEW.cloudflare_zone_id IS NULL AND NEW.openrouter_group_kind IS NULL
  AND NEW.github_product_id IS NULL AND NEW.aimlapi_model_id IS NULL AND NEW.moonshot_product_id IS NULL AND NEW.resolved_at IS NULL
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

CREATE TRIGGER clear_mismatched_moonshot_product_selection
AFTER UPDATE OF moonshot_connection_id,moonshot_product_connection_id ON cost_anomaly_notification_settings
WHEN NEW.moonshot_product_connection_id IS NOT NULL AND NEW.moonshot_product_connection_id IS NOT NEW.moonshot_connection_id
BEGIN
  UPDATE cost_anomaly_notification_settings SET moonshot_product_connection_id=NULL WHERE id=NEW.id;
END;

CREATE TRIGGER cancel_deselected_moonshot_product_deliveries
AFTER UPDATE OF moonshot_connection_id,moonshot_product_connection_id ON cost_anomaly_notification_settings
WHEN OLD.moonshot_product_connection_id IS NOT NULL AND (OLD.moonshot_connection_id IS NOT NEW.moonshot_connection_id
  OR OLD.moonshot_product_connection_id IS NOT NEW.moonshot_product_connection_id)
BEGIN
  DELETE FROM notification_outbox WHERE state='pending' AND EXISTS (
    SELECT 1 FROM cost_anomaly_incidents i WHERE i.id=notification_outbox.anomaly_incident_id
      AND i.moonshot_product_id IS NOT NULL AND i.moonshot_product_last_connection_id=OLD.moonshot_product_connection_id
  );
END;
