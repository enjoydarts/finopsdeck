ALTER TABLE cost_anomaly_notification_settings ADD COLUMN oci_dimension_digest_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (oci_dimension_digest_enabled IN (0, 1));

ALTER TABLE notification_outbox ADD COLUMN oci_dimension_incident_id TEXT REFERENCES oci_cost_dimension_incidents(id) ON DELETE CASCADE
  CHECK (oci_dimension_incident_id IS NULL OR (alert_id IS NULL AND threshold_alert_id IS NULL
    AND anomaly_incident_id IS NULL AND contract_reminder_id IS NULL));
CREATE INDEX notification_oci_dimension_incident ON notification_outbox(oci_dimension_incident_id)
  WHERE oci_dimension_incident_id IS NOT NULL;

-- Keep delivery identity after the outbox has compacted or the monitored connection changes.
CREATE TABLE oci_cost_dimension_digest_deliveries (
  billing_account_key TEXT NOT NULL,
  currency TEXT NOT NULL,
  opened_day TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('slack', 'discord')),
  PRIMARY KEY (billing_account_key, currency, opened_day, channel)
);
CREATE TRIGGER record_oci_cost_dimension_digest AFTER INSERT ON notification_outbox
WHEN NEW.oci_dimension_incident_id IS NOT NULL
BEGIN
  INSERT INTO oci_cost_dimension_digest_deliveries (billing_account_key, currency, opened_day, channel)
    SELECT billing_account_key, currency, opened_day, NEW.channel
    FROM oci_cost_dimension_incidents WHERE id = NEW.oci_dimension_incident_id;
END;

DROP INDEX notification_pending_test;
CREATE UNIQUE INDEX notification_pending_test ON notification_outbox(channel)
  WHERE state = 'pending' AND alert_id IS NULL AND threshold_alert_id IS NULL AND anomaly_incident_id IS NULL
    AND contract_reminder_id IS NULL AND oci_dimension_incident_id IS NULL;
DROP TRIGGER record_notification_test;
CREATE TRIGGER record_notification_test AFTER INSERT ON notification_outbox
WHEN NEW.alert_id IS NULL AND NEW.threshold_alert_id IS NULL AND NEW.anomaly_incident_id IS NULL
  AND NEW.contract_reminder_id IS NULL AND NEW.oci_dimension_incident_id IS NULL
BEGIN
  UPDATE notification_channels SET last_test_at = NEW.due_at WHERE kind = NEW.channel;
END;

CREATE TRIGGER cancel_disabled_oci_dimension_digests
AFTER UPDATE OF enabled, oci_dimension_digest_enabled, oci_connection_id ON cost_anomaly_notification_settings
WHEN (OLD.enabled = 1 AND NEW.enabled = 0) OR (OLD.oci_dimension_digest_enabled = 1 AND NEW.oci_dimension_digest_enabled = 0)
  OR OLD.oci_connection_id IS NOT NEW.oci_connection_id
BEGIN
  DELETE FROM notification_outbox WHERE oci_dimension_incident_id IS NOT NULL AND state = 'pending';
END;

CREATE TRIGGER cancel_resolved_oci_dimension_digests AFTER UPDATE OF resolved_at ON oci_cost_dimension_incidents
WHEN OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM oci_cost_dimension_incidents
  WHERE billing_account_key = NEW.billing_account_key AND currency = NEW.currency AND opened_day = NEW.opened_day
    AND resolved_at IS NULL
)
BEGIN
  DELETE FROM notification_outbox WHERE state = 'pending' AND oci_dimension_incident_id IN (
    SELECT id FROM oci_cost_dimension_incidents
    WHERE billing_account_key = NEW.billing_account_key AND currency = NEW.currency AND opened_day = NEW.opened_day
  );
END;
