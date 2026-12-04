ALTER TABLE cost_anomaly_notification_settings ADD COLUMN github_product_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

ALTER TABLE cost_anomaly_incidents ADD COLUMN github_product_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN github_product_label TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN github_product_last_day TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN github_product_last_receipt_at TEXT;
-- A replacement credential can advance the episode while the original connection identifies its opening evidence.
ALTER TABLE cost_anomaly_incidents ADD COLUMN github_product_last_connection_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN github_product_generation INTEGER CHECK (
  (github_product_id IS NULL AND github_product_label IS NULL AND github_product_last_day IS NULL
    AND github_product_last_receipt_at IS NULL AND github_product_last_connection_id IS NULL AND github_product_generation IS NULL)
  OR (github_product_id IS NOT NULL AND github_product_id GLOB 'product/?*'
    AND github_product_label IS NOT NULL AND length(github_product_label) BETWEEN 1 AND 1024
    AND metric_id='github.daily_metered_cost/' || github_product_id AND currency='USD' AND billing_account_key IS NOT NULL
    AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL AND openrouter_group_kind IS NULL
    AND github_product_last_day IS NOT NULL AND github_product_last_day>=last_anomaly_day
    AND github_product_last_receipt_at IS NOT NULL AND github_product_last_connection_id IS NOT NULL
    AND github_product_generation IS NOT NULL AND github_product_generation>=0)
);

-- Preserve the leading lookup columns and partial predicate used by older OpenRouter workers.
-- One credential can collect different payers over its lifetime.
DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency,
  CASE WHEN github_product_id IS NOT NULL THEN billing_account_key ELSE '' END)
  WHERE resolved_at IS NULL AND metric_id NOT IN (
    'oci.daily_cost','cloudflare.daily_billed_usage_cost','moonshot.daily_billed_fee','github.daily_metered_cost'
  ) AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL;
CREATE UNIQUE INDEX github_cost_anomaly_active_product ON cost_anomaly_incidents(billing_account_key,github_product_id,currency)
  WHERE resolved_at IS NULL AND github_product_id IS NOT NULL;
CREATE INDEX dashboard_open_github_product ON cost_anomaly_incidents(github_product_last_connection_id,opened_at DESC,id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL AND github_product_id IS NOT NULL;

CREATE TRIGGER immutable_github_product_opening BEFORE UPDATE OF github_product_id,github_product_label ON cost_anomaly_incidents
WHEN OLD.github_product_id IS NOT NEW.github_product_id OR OLD.github_product_label IS NOT NEW.github_product_label
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

DROP VIEW account_cost_anomaly_incident_items;
CREATE VIEW account_cost_anomaly_incident_items AS
  SELECT id,connection_id,CASE WHEN github_product_id IS NOT NULL THEN 'github.daily_metered_cost'
    WHEN openrouter_group_kind IS NOT NULL THEN 'openrouter.daily_inference_cost'
    WHEN cloudflare_zone_id IS NOT NULL THEN 'cloudflare.daily_zone_billed_usage_cost' ELSE metric_id END AS metric_id,
    currency,CASE WHEN openrouter_group_kind='model' OR cloudflare_zone_id IS NOT NULL THEN 'resource'
      WHEN openrouter_group_kind='provider' OR cloudflare_product_label IS NOT NULL OR github_product_id IS NOT NULL
        THEN 'service' ELSE 'account' END AS scope_kind,
    COALESCE(github_product_id,openrouter_group_id,cloudflare_zone_id,CASE WHEN cloudflare_product_label IS NOT NULL THEN metric_id END) AS resource_id,
    COALESCE(github_product_label,openrouter_group_label,cloudflare_zone_label,cloudflare_product_label) AS resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM cost_anomaly_incidents;

DROP TRIGGER enqueue_cost_anomaly;
CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.cloudflare_product_label IS NULL AND NEW.cloudflare_zone_id IS NULL AND NEW.openrouter_group_kind IS NULL
  AND NEW.github_product_id IS NULL AND NEW.resolved_at IS NULL AND (SELECT enabled FROM cost_anomaly_notification_settings WHERE id=1)=1
BEGIN
  INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
    SELECT n.kind,NEW.id,a.locale,a.time_zone,COALESCE(unixepoch(NEW.opened_at),unixepoch())*1000
    FROM notification_channels n CROSS JOIN admin a WHERE n.enabled=1 AND a.id=1;
END;

CREATE TRIGGER clear_mismatched_github_product_selection
AFTER UPDATE OF github_connection_id,github_product_connection_id ON cost_anomaly_notification_settings
WHEN NEW.github_product_connection_id IS NOT NULL AND NEW.github_product_connection_id IS NOT NEW.github_connection_id
BEGIN
  UPDATE cost_anomaly_notification_settings SET github_product_connection_id=NULL WHERE id=NEW.id;
END;

CREATE TRIGGER cancel_deselected_github_product_deliveries
AFTER UPDATE OF github_connection_id,github_product_connection_id ON cost_anomaly_notification_settings
WHEN OLD.github_product_connection_id IS NOT NULL AND (OLD.github_connection_id IS NOT NEW.github_connection_id
  OR OLD.github_product_connection_id IS NOT NEW.github_product_connection_id)
BEGIN
  DELETE FROM notification_outbox WHERE state='pending' AND EXISTS (
    SELECT 1 FROM cost_anomaly_incidents i WHERE i.id=notification_outbox.anomaly_incident_id
      AND i.connection_id=OLD.github_product_connection_id AND i.github_product_id IS NOT NULL
  );
END;
