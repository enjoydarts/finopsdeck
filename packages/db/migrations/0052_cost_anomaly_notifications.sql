CREATE TABLE cost_anomaly_notification_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))
);
INSERT INTO cost_anomaly_notification_settings (id) VALUES (1);

ALTER TABLE notification_outbox ADD COLUMN anomaly_incident_id TEXT REFERENCES cost_anomaly_incidents(id) ON DELETE CASCADE
  CHECK (anomaly_incident_id IS NULL OR (alert_id IS NULL AND threshold_alert_id IS NULL));
CREATE UNIQUE INDEX notification_anomaly_delivery ON notification_outbox(anomaly_incident_id, channel)
  WHERE anomaly_incident_id IS NOT NULL;

DROP INDEX notification_pending_test;
CREATE UNIQUE INDEX notification_pending_test ON notification_outbox(channel)
  WHERE state = 'pending' AND alert_id IS NULL AND threshold_alert_id IS NULL AND anomaly_incident_id IS NULL;
DROP TRIGGER record_notification_test;
CREATE TRIGGER record_notification_test AFTER INSERT ON notification_outbox
WHEN NEW.alert_id IS NULL AND NEW.threshold_alert_id IS NULL AND NEW.anomaly_incident_id IS NULL
BEGIN
  UPDATE notification_channels SET last_test_at = NEW.due_at WHERE kind = NEW.channel;
END;

CREATE TRIGGER enqueue_cost_anomaly AFTER INSERT ON cost_anomaly_incidents
WHEN NEW.resolved_at IS NULL AND (SELECT enabled FROM cost_anomaly_notification_settings WHERE id = 1) = 1
BEGIN
  INSERT INTO notification_outbox (channel, anomaly_incident_id, locale, time_zone, due_at)
    SELECT n.kind, NEW.id, a.locale, a.time_zone, COALESCE(unixepoch(NEW.opened_at), unixepoch()) * 1000
    FROM notification_channels n CROSS JOIN admin a
    WHERE n.enabled = 1 AND a.id = 1;
END;

CREATE TRIGGER cancel_resolved_anomaly_deliveries AFTER UPDATE OF resolved_at ON cost_anomaly_incidents
WHEN OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL
BEGIN
  DELETE FROM notification_outbox WHERE anomaly_incident_id = NEW.id AND state = 'pending';
END;

CREATE TRIGGER cancel_disabled_anomaly_deliveries AFTER UPDATE OF enabled ON cost_anomaly_notification_settings
WHEN OLD.enabled = 1 AND NEW.enabled = 0
BEGIN
  DELETE FROM notification_outbox WHERE anomaly_incident_id IS NOT NULL AND state = 'pending';
END;
