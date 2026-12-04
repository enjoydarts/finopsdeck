ALTER TABLE cost_anomaly_notification_settings ADD COLUMN openrouter_group_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

ALTER TABLE cost_anomaly_incidents ADD COLUMN openrouter_group_kind TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN openrouter_group_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN openrouter_group_label TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN openrouter_group_last_day TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN openrouter_group_last_receipt_at TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN openrouter_group_generation INTEGER CHECK (
  (openrouter_group_kind IS NULL AND openrouter_group_id IS NULL AND openrouter_group_label IS NULL
    AND openrouter_group_last_day IS NULL AND openrouter_group_last_receipt_at IS NULL AND openrouter_group_generation IS NULL)
  OR (openrouter_group_kind IS NOT NULL AND openrouter_group_kind IN ('provider','model')
    AND openrouter_group_id IS NOT NULL AND openrouter_group_id GLOB (openrouter_group_kind || '/?*')
    AND openrouter_group_label IS NOT NULL AND length(openrouter_group_label) BETWEEN 1 AND 256
    AND metric_id='openrouter.daily_inference_cost/' || openrouter_group_id AND currency='USD'
    AND billing_account_key IS NULL AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL
    AND openrouter_group_last_day IS NOT NULL AND openrouter_group_last_day>=last_anomaly_day
    AND openrouter_group_last_receipt_at IS NOT NULL AND openrouter_group_generation IS NOT NULL AND openrouter_group_generation>=0)
);

-- The stored metric includes the stable group ID for both existing uniqueness constraints.
CREATE INDEX dashboard_open_openrouter_group ON cost_anomaly_incidents(connection_id,opened_at DESC,id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL AND openrouter_group_kind IS NOT NULL;

CREATE TRIGGER immutable_openrouter_group_opening BEFORE UPDATE OF openrouter_group_kind,openrouter_group_id,openrouter_group_label
ON cost_anomaly_incidents
WHEN OLD.openrouter_group_kind IS NOT NEW.openrouter_group_kind OR OLD.openrouter_group_id IS NOT NEW.openrouter_group_id
  OR OLD.openrouter_group_label IS NOT NEW.openrouter_group_label
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

DROP VIEW account_cost_anomaly_incident_items;
CREATE VIEW account_cost_anomaly_incident_items AS
  SELECT id,connection_id,CASE WHEN openrouter_group_kind IS NOT NULL THEN 'openrouter.daily_inference_cost'
    WHEN cloudflare_zone_id IS NOT NULL THEN 'cloudflare.daily_zone_billed_usage_cost' ELSE metric_id END AS metric_id,
    currency,CASE WHEN openrouter_group_kind='model' OR cloudflare_zone_id IS NOT NULL THEN 'resource'
      WHEN openrouter_group_kind='provider' OR cloudflare_product_label IS NOT NULL THEN 'service' ELSE 'account' END AS scope_kind,
    COALESCE(openrouter_group_id,cloudflare_zone_id,CASE WHEN cloudflare_product_label IS NOT NULL THEN metric_id END) AS resource_id,
    COALESCE(openrouter_group_label,cloudflare_zone_label,cloudflare_product_label) AS resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM cost_anomaly_incidents;

DROP TRIGGER enqueue_cost_anomaly;
CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.cloudflare_product_label IS NULL AND NEW.cloudflare_zone_id IS NULL AND NEW.openrouter_group_kind IS NULL
  AND NEW.resolved_at IS NULL AND (SELECT enabled FROM cost_anomaly_notification_settings WHERE id=1)=1
BEGIN
  INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
    SELECT n.kind,NEW.id,a.locale,a.time_zone,COALESCE(unixepoch(NEW.opened_at),unixepoch())*1000
    FROM notification_channels n CROSS JOIN admin a WHERE n.enabled=1 AND a.id=1;
END;

-- Older workers write only the account connection. Changing the account clears the previous opt-in
-- even if the same account is reselected before the next scheduled assessment.
CREATE TRIGGER clear_mismatched_openrouter_group_selection
AFTER UPDATE OF openrouter_connection_id,openrouter_group_connection_id ON cost_anomaly_notification_settings
WHEN NEW.openrouter_group_connection_id IS NOT NULL AND NEW.openrouter_group_connection_id IS NOT NEW.openrouter_connection_id
BEGIN
  UPDATE cost_anomaly_notification_settings SET openrouter_group_connection_id=NULL WHERE id=NEW.id;
END;

CREATE TRIGGER cancel_deselected_openrouter_group_deliveries
AFTER UPDATE OF openrouter_connection_id,openrouter_group_connection_id ON cost_anomaly_notification_settings
WHEN OLD.openrouter_group_connection_id IS NOT NULL AND (OLD.openrouter_connection_id IS NOT NEW.openrouter_connection_id
  OR OLD.openrouter_group_connection_id IS NOT NEW.openrouter_group_connection_id)
BEGIN
  DELETE FROM notification_outbox WHERE state='pending' AND EXISTS (
    SELECT 1 FROM cost_anomaly_incidents i WHERE i.id=notification_outbox.anomaly_incident_id
      AND i.connection_id=OLD.openrouter_group_connection_id AND i.openrouter_group_kind IS NOT NULL
  );
END;
