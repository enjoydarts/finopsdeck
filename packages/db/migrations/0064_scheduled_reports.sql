CREATE TABLE scheduled_report_settings (
  cadence TEXT NOT NULL PRIMARY KEY CHECK (cadence IN ('daily', 'weekly', 'monthly')),
  mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'active', 'muted')),
  severity TEXT NOT NULL DEFAULT 'all' CHECK (severity IN ('all', 'critical')),
  time_zone TEXT,
  revision TEXT NOT NULL DEFAULT '',
  next_run_at INTEGER,
  last_period_end TEXT,
  retry_not_before INTEGER NOT NULL DEFAULT 0,
  CHECK ((mode = 'active' AND time_zone IS NOT NULL AND next_run_at IS NOT NULL)
    OR (mode <> 'active' AND next_run_at IS NULL))
);
INSERT INTO scheduled_report_settings(cadence) VALUES ('daily'), ('weekly'), ('monthly');

ALTER TABLE notification_outbox ADD COLUMN scheduled_report_cadence TEXT REFERENCES scheduled_report_settings(cadence)
  CHECK (scheduled_report_cadence IS NULL OR (alert_id IS NULL AND threshold_alert_id IS NULL
    AND anomaly_incident_id IS NULL AND contract_reminder_id IS NULL AND oci_dimension_incident_id IS NULL));
ALTER TABLE notification_outbox ADD COLUMN scheduled_report_payload TEXT
  CHECK ((scheduled_report_cadence IS NULL AND scheduled_report_payload IS NULL)
    OR (scheduled_report_cadence IS NOT NULL AND scheduled_report_payload IS NOT NULL
      AND length(CAST(scheduled_report_payload AS BLOB)) <= 8192 AND json_valid(scheduled_report_payload)));
ALTER TABLE notification_outbox ADD COLUMN scheduled_report_period_end TEXT
  CHECK ((scheduled_report_cadence IS NULL AND scheduled_report_period_end IS NULL)
    OR (scheduled_report_cadence IS NOT NULL AND scheduled_report_period_end IS NOT NULL
      AND scheduled_report_period_end GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'));

CREATE UNIQUE INDEX notification_pending_scheduled_report ON notification_outbox(channel, scheduled_report_cadence)
  WHERE state = 'pending' AND scheduled_report_cadence IS NOT NULL;

DROP INDEX notification_pending_test;
CREATE UNIQUE INDEX notification_pending_test ON notification_outbox(channel)
  WHERE state = 'pending' AND alert_id IS NULL AND threshold_alert_id IS NULL AND anomaly_incident_id IS NULL
    AND contract_reminder_id IS NULL AND oci_dimension_incident_id IS NULL AND scheduled_report_cadence IS NULL;
DROP TRIGGER record_notification_test;
CREATE TRIGGER record_notification_test AFTER INSERT ON notification_outbox
WHEN NEW.alert_id IS NULL AND NEW.threshold_alert_id IS NULL AND NEW.anomaly_incident_id IS NULL
  AND NEW.contract_reminder_id IS NULL AND NEW.oci_dimension_incident_id IS NULL AND NEW.scheduled_report_cadence IS NULL
BEGIN
  UPDATE notification_channels SET last_test_at = NEW.due_at WHERE kind = NEW.channel;
END;

CREATE TRIGGER cancel_changed_scheduled_reports AFTER UPDATE OF revision ON scheduled_report_settings
WHEN OLD.revision <> NEW.revision
BEGIN
  DELETE FROM notification_outbox WHERE scheduled_report_cadence = NEW.cadence AND state = 'pending';
END;

CREATE INDEX scheduled_report_alerts_by_kind_time ON alerts(kind, created_at);
CREATE INDEX scheduled_report_thresholds_by_kind_time ON threshold_alerts(kind, created_at);
CREATE INDEX scheduled_report_critical_quota_by_time ON threshold_alerts(created_at)
  WHERE kind = 'quota_threshold' AND threshold = '100';
