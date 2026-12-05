ALTER TABLE cost_anomaly_notification_settings ADD COLUMN aimlapi_model_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_model_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_model_label TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_model_last_day TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_model_last_receipt_at TEXT;
-- A replacement credential can advance an episode. The opening connection remains immutable.
ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_model_last_connection_id TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_model_generation INTEGER;
ALTER TABLE cost_anomaly_incidents ADD COLUMN aimlapi_model_opening_evidence TEXT CHECK (
  (aimlapi_model_id IS NULL AND aimlapi_model_label IS NULL AND aimlapi_model_last_day IS NULL
    AND aimlapi_model_last_receipt_at IS NULL AND aimlapi_model_last_connection_id IS NULL
    AND aimlapi_model_generation IS NULL AND aimlapi_model_opening_evidence IS NULL
    AND metric_id NOT GLOB 'aimlapi.daily_reported_model_cost/*')
  OR (aimlapi_model_id IS NOT NULL AND aimlapi_model_label IS NOT NULL
    AND length(aimlapi_model_label) BETWEEN 1 AND 200
    AND length(aimlapi_model_label)=length(CAST(aimlapi_model_label AS BLOB))
    AND aimlapi_model_label GLOB '[A-Za-z0-9]*' AND aimlapi_model_label NOT GLOB '*[^A-Za-z0-9_.:@+/-]*'
    AND aimlapi_model_label NOT GLOB '*/' AND aimlapi_model_label NOT GLOB '*/[^A-Za-z0-9]*'
    AND lower(aimlapi_model_label) NOT GLOB 'sk[-_]*' AND lower(aimlapi_model_label) NOT GLOB 'bearer*'
    AND lower(aimlapi_model_label) NOT GLOB 'apikey*' AND lower(aimlapi_model_label) NOT GLOB 'api[-_]key*'
    AND aimlapi_model_id='model/' || replace(replace(replace(replace(aimlapi_model_label,
      '/', '%2F'), '@', '%40'), ':', '%3A'), '+', '%2B')
    AND billing_account_key IS NOT NULL AND length(CAST(billing_account_key AS BLOB))=64
    AND length(billing_account_key)=64 AND billing_account_key NOT GLOB '*[^0-9a-f]*'
    AND metric_id='aimlapi.daily_reported_model_cost/' || billing_account_key || '/' || aimlapi_model_id
    AND currency='USD' AND aimlapi_opening_evidence IS NULL AND github_product_id IS NULL
    AND openrouter_group_kind IS NULL AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL
    AND aimlapi_model_last_day IS NOT NULL AND aimlapi_model_last_day>=last_anomaly_day
    AND aimlapi_model_last_receipt_at IS NOT NULL AND aimlapi_model_last_connection_id IS NOT NULL
    AND typeof(aimlapi_model_generation)='integer' AND aimlapi_model_generation>=0
    AND typeof(aimlapi_model_opening_evidence)='text'
    AND length(CAST(aimlapi_model_opening_evidence AS BLOB))<=16384
    AND CASE WHEN json_valid(aimlapi_model_opening_evidence) THEN json_type(aimlapi_model_opening_evidence)='array' ELSE 0 END)
);

CREATE UNIQUE INDEX aimlapi_model_anomaly_active ON cost_anomaly_incidents(billing_account_key,aimlapi_model_id,currency)
  WHERE resolved_at IS NULL AND aimlapi_model_id IS NOT NULL;
CREATE INDEX dashboard_open_aimlapi_model ON cost_anomaly_incidents(aimlapi_model_last_connection_id,opened_at DESC,id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL AND aimlapi_model_id IS NOT NULL;

CREATE TRIGGER immutable_aimlapi_model_opening
BEFORE UPDATE OF aimlapi_model_id,aimlapi_model_label,aimlapi_model_opening_evidence ON cost_anomaly_incidents
WHEN OLD.aimlapi_model_id IS NOT NEW.aimlapi_model_id OR OLD.aimlapi_model_label IS NOT NEW.aimlapi_model_label
  OR OLD.aimlapi_model_opening_evidence IS NOT NEW.aimlapi_model_opening_evidence
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

CREATE TABLE aimlapi_model_anomaly_assessed_days (
  billing_account_key TEXT PRIMARY KEY CHECK (length(billing_account_key)=64 AND length(CAST(billing_account_key AS BLOB))=64
    AND billing_account_key NOT GLOB '*[^0-9a-f]*'),
  last_assessed_day TEXT NOT NULL,
  last_assessed_token TEXT NOT NULL CHECK (typeof(last_assessed_token)='text' AND length(last_assessed_token)=32
    AND length(CAST(last_assessed_token AS BLOB))=32 AND last_assessed_token NOT GLOB '*[^0-9a-f]*')
) WITHOUT ROWID;

DROP VIEW account_cost_anomaly_incident_items;
CREATE VIEW account_cost_anomaly_incident_items AS
  SELECT id,connection_id,CASE WHEN aimlapi_model_id IS NOT NULL THEN 'aimlapi.daily_reported_model_cost'
    WHEN github_product_id IS NOT NULL THEN 'github.daily_metered_cost'
    WHEN openrouter_group_kind IS NOT NULL THEN 'openrouter.daily_inference_cost'
    WHEN cloudflare_zone_id IS NOT NULL THEN 'cloudflare.daily_zone_billed_usage_cost' ELSE metric_id END AS metric_id,
    currency,CASE WHEN aimlapi_model_id IS NOT NULL OR openrouter_group_kind='model' OR cloudflare_zone_id IS NOT NULL THEN 'resource'
      WHEN openrouter_group_kind='provider' OR cloudflare_product_label IS NOT NULL OR github_product_id IS NOT NULL
        THEN 'service' ELSE 'account' END AS scope_kind,
    COALESCE(aimlapi_model_id,github_product_id,openrouter_group_id,cloudflare_zone_id,
      CASE WHEN cloudflare_product_label IS NOT NULL THEN metric_id END) AS resource_id,
    COALESCE(aimlapi_model_label,github_product_label,openrouter_group_label,cloudflare_zone_label,cloudflare_product_label) AS resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM cost_anomaly_incidents;

-- Model notifications are chosen after all same-day openings are known.
DROP TRIGGER enqueue_cost_anomaly;
CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.cloudflare_product_label IS NULL AND NEW.cloudflare_zone_id IS NULL AND NEW.openrouter_group_kind IS NULL
  AND NEW.github_product_id IS NULL AND NEW.aimlapi_model_id IS NULL AND NEW.resolved_at IS NULL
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

CREATE TRIGGER clear_mismatched_aimlapi_model_selection
AFTER UPDATE OF aimlapi_connection_id,aimlapi_model_connection_id ON cost_anomaly_notification_settings
WHEN NEW.aimlapi_model_connection_id IS NOT NULL AND NEW.aimlapi_model_connection_id IS NOT NEW.aimlapi_connection_id
BEGIN
  UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id=NULL WHERE id=NEW.id;
END;

CREATE TRIGGER cancel_deselected_aimlapi_model_deliveries
AFTER UPDATE OF aimlapi_connection_id,aimlapi_model_connection_id ON cost_anomaly_notification_settings
WHEN OLD.aimlapi_model_connection_id IS NOT NULL AND (OLD.aimlapi_connection_id IS NOT NEW.aimlapi_connection_id
  OR OLD.aimlapi_model_connection_id IS NOT NEW.aimlapi_model_connection_id)
BEGIN
  DELETE FROM notification_outbox WHERE state='pending' AND EXISTS (
    SELECT 1 FROM cost_anomaly_incidents i WHERE i.id=notification_outbox.anomaly_incident_id
      AND i.connection_id=OLD.aimlapi_model_connection_id AND i.aimlapi_model_id IS NOT NULL
  );
END;
