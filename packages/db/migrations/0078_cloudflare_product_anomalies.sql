ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_product_label TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_product_last_day TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_product_context TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN cloudflare_product_receipt_at TEXT CHECK (
  (cloudflare_product_label IS NULL AND cloudflare_product_last_day IS NULL AND cloudflare_product_context IS NULL
    AND cloudflare_product_receipt_at IS NULL)
  OR (cloudflare_product_label IS NOT NULL AND cloudflare_product_last_day IS NOT NULL
    AND cloudflare_product_last_day >= last_anomaly_day AND cloudflare_product_context IS NOT NULL
    AND json_valid(cloudflare_product_context) AND cloudflare_product_receipt_at IS NOT NULL
    AND billing_account_key IS NOT NULL AND metric_id GLOB 'cloudflare.daily_?*_billed_usage_cost')
);

DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency)
  WHERE resolved_at IS NULL AND metric_id <> 'oci.daily_cost' AND metric_id <> 'cloudflare.daily_billed_usage_cost'
    AND cloudflare_product_label IS NULL;
CREATE UNIQUE INDEX cloudflare_cost_anomaly_active_product ON cost_anomaly_incidents(billing_account_key,currency,metric_id)
  WHERE resolved_at IS NULL AND cloudflare_product_label IS NOT NULL;
CREATE INDEX dashboard_open_cloudflare_product ON cost_anomaly_incidents(connection_id,opened_at DESC,id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL AND cloudflare_product_label IS NOT NULL;

CREATE TRIGGER immutable_cloudflare_product_opening BEFORE UPDATE OF cloudflare_product_label,cloudflare_product_receipt_at
ON cost_anomaly_incidents WHEN OLD.cloudflare_product_label IS NOT NEW.cloudflare_product_label
  OR OLD.cloudflare_product_receipt_at IS NOT NEW.cloudflare_product_receipt_at
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

DROP VIEW account_cost_anomaly_incident_items;
CREATE VIEW account_cost_anomaly_incident_items AS
  SELECT id,connection_id,metric_id,currency,CASE WHEN cloudflare_product_label IS NULL THEN 'account' ELSE 'service' END AS scope_kind,
    CASE WHEN cloudflare_product_label IS NOT NULL THEN metric_id END AS resource_id,cloudflare_product_label AS resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM cost_anomaly_incidents;

-- The application selects one representative product opening from each assessment.
DROP TRIGGER enqueue_cost_anomaly;
CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.cloudflare_product_label IS NULL AND NEW.resolved_at IS NULL
  AND (SELECT enabled FROM cost_anomaly_notification_settings WHERE id=1)=1
BEGIN
  INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at)
    SELECT n.kind,NEW.id,a.locale,a.time_zone,COALESCE(unixepoch(NEW.opened_at),unixepoch())*1000
    FROM notification_channels n CROSS JOIN admin a WHERE n.enabled=1 AND a.id=1;
END;

CREATE TRIGGER cancel_deselected_cloudflare_product_deliveries
AFTER UPDATE OF cloudflare_connection_id ON cost_anomaly_notification_settings
WHEN OLD.cloudflare_connection_id IS NOT NEW.cloudflare_connection_id
BEGIN
  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents WHERE connection_id=OLD.cloudflare_connection_id AND cloudflare_product_label IS NOT NULL
  );
END;
