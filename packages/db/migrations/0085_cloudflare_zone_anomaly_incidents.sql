ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_zone_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_zone_label TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_zone_last_day TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_zone_context TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_zone_receipt_at TEXT CHECK (
  (cloudflare_zone_id IS NULL AND cloudflare_zone_label IS NULL AND cloudflare_zone_last_day IS NULL
    AND cloudflare_zone_context IS NULL AND cloudflare_zone_receipt_at IS NULL)
  OR (cloudflare_zone_id IS NOT NULL AND length(cloudflare_zone_id)=32 AND cloudflare_zone_id NOT GLOB '*[^0-9a-f]*'
    AND metric_id='cloudflare.daily_zone_billed_usage_cost/' || cloudflare_zone_id
    AND billing_account_key IS NOT NULL AND cloudflare_product_label IS NULL
    AND cloudflare_zone_label IS NOT NULL AND length(cloudflare_zone_label) BETWEEN 1 AND 253
    AND cloudflare_zone_last_day IS NOT NULL AND cloudflare_zone_last_day>=last_anomaly_day
    AND cloudflare_zone_context IS NOT NULL AND json_valid(cloudflare_zone_context) AND cloudflare_zone_receipt_at IS NOT NULL)
);

DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency)
  WHERE resolved_at IS NULL AND metric_id <> 'oci.daily_cost' AND metric_id <> 'cloudflare.daily_billed_usage_cost'
    AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL;
CREATE UNIQUE INDEX cloudflare_cost_anomaly_active_zone ON cost_anomaly_incidents(billing_account_key,currency,cloudflare_zone_id)
  WHERE resolved_at IS NULL AND cloudflare_zone_id IS NOT NULL;
CREATE INDEX dashboard_open_cloudflare_zone ON cost_anomaly_incidents(connection_id,opened_at DESC,id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL AND cloudflare_zone_id IS NOT NULL;

CREATE TRIGGER immutable_cloudflare_zone_opening BEFORE UPDATE OF cloudflare_zone_id,cloudflare_zone_label,cloudflare_zone_receipt_at
ON cost_anomaly_incidents WHEN OLD.cloudflare_zone_id IS NOT NEW.cloudflare_zone_id
  OR OLD.cloudflare_zone_label IS NOT NEW.cloudflare_zone_label OR OLD.cloudflare_zone_receipt_at IS NOT NEW.cloudflare_zone_receipt_at
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

-- The stored metric includes the zone ID for the existing connection/metric/currency/opened_day uniqueness constraint.
DROP VIEW account_cost_anomaly_incident_items;
CREATE VIEW account_cost_anomaly_incident_items AS
  SELECT id,connection_id,CASE WHEN cloudflare_zone_id IS NOT NULL THEN 'cloudflare.daily_zone_billed_usage_cost' ELSE metric_id END AS metric_id,
    currency,CASE WHEN cloudflare_zone_id IS NOT NULL THEN 'resource' WHEN cloudflare_product_label IS NOT NULL THEN 'service' ELSE 'account' END AS scope_kind,
    COALESCE(cloudflare_zone_id,CASE WHEN cloudflare_product_label IS NOT NULL THEN metric_id END) AS resource_id,
    COALESCE(cloudflare_zone_label,cloudflare_product_label) AS resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM cost_anomaly_incidents;

DROP TRIGGER enqueue_cost_anomaly;
CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.cloudflare_product_label IS NULL AND NEW.cloudflare_zone_id IS NULL AND NEW.resolved_at IS NULL
  AND (SELECT enabled FROM cost_anomaly_notification_settings WHERE id=1)=1
BEGIN
  INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at)
    SELECT n.kind,NEW.id,a.locale,a.time_zone,COALESCE(unixepoch(NEW.opened_at),unixepoch())*1000
    FROM notification_channels n CROSS JOIN admin a WHERE n.enabled=1 AND a.id=1;
END;

CREATE TRIGGER cancel_deselected_cloudflare_zone_deliveries
AFTER UPDATE OF cloudflare_connection_id ON cost_anomaly_notification_settings
WHEN OLD.cloudflare_connection_id IS NOT NEW.cloudflare_connection_id
BEGIN
  DELETE FROM notification_outbox WHERE state='pending' AND EXISTS (
    SELECT 1 FROM cost_anomaly_incidents i WHERE i.id=notification_outbox.anomaly_incident_id
      AND i.connection_id=OLD.cloudflare_connection_id AND i.cloudflare_zone_id IS NOT NULL
  );
END;
