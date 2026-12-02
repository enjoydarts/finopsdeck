CREATE TABLE contract_reminder_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  next_scan_at INTEGER NOT NULL DEFAULT 0,
  scan_lease_until INTEGER NOT NULL DEFAULT 0
);
INSERT INTO contract_reminder_settings (id) VALUES (1);

-- Preserve a running scan's lease. Its completion leaves this wake-up intact.
CREATE TRIGGER wake_new_contract_reminder_scan AFTER INSERT ON fixed_contracts
WHEN NEW.archived_at IS NULL
BEGIN
  UPDATE contract_reminder_settings SET next_scan_at = 0 WHERE id = 1 AND enabled = 1 AND next_scan_at <> 0;
END;
CREATE TRIGGER wake_changed_contract_reminder_scan AFTER UPDATE OF cadence, starts_on, ends_on, first_renewal_on ON fixed_contracts
WHEN NEW.archived_at IS NULL AND (OLD.cadence <> NEW.cadence OR OLD.starts_on <> NEW.starts_on
  OR OLD.ends_on IS NOT NEW.ends_on OR OLD.first_renewal_on <> NEW.first_renewal_on)
BEGIN
  UPDATE contract_reminder_settings SET next_scan_at = 0 WHERE id = 1 AND enabled = 1 AND next_scan_at <> 0;
END;

-- Outbox history is compacted after delivery. Keep the occurrence identity independently.
CREATE TABLE contract_renewal_reminders (
  id INTEGER PRIMARY KEY,
  contract_id TEXT NOT NULL REFERENCES fixed_contracts(id) ON DELETE CASCADE,
  renewal_on TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  UNIQUE (contract_id, renewal_on)
);
ALTER TABLE notification_outbox ADD COLUMN contract_reminder_id INTEGER REFERENCES contract_renewal_reminders(id) ON DELETE CASCADE
  CHECK (contract_reminder_id IS NULL OR (alert_id IS NULL AND threshold_alert_id IS NULL AND anomaly_incident_id IS NULL));
CREATE UNIQUE INDEX notification_contract_delivery ON notification_outbox(contract_reminder_id, channel)
  WHERE contract_reminder_id IS NOT NULL;

DROP INDEX notification_pending_test;
CREATE UNIQUE INDEX notification_pending_test ON notification_outbox(channel)
  WHERE state = 'pending' AND alert_id IS NULL AND threshold_alert_id IS NULL AND anomaly_incident_id IS NULL AND contract_reminder_id IS NULL;
DROP TRIGGER record_notification_test;
CREATE TRIGGER record_notification_test AFTER INSERT ON notification_outbox
WHEN NEW.alert_id IS NULL AND NEW.threshold_alert_id IS NULL AND NEW.anomaly_incident_id IS NULL AND NEW.contract_reminder_id IS NULL
BEGIN
  UPDATE notification_channels SET last_test_at = NEW.due_at WHERE kind = NEW.channel;
END;

CREATE TRIGGER enqueue_contract_renewal AFTER INSERT ON contract_renewal_reminders
BEGIN
  INSERT INTO notification_outbox(channel, contract_reminder_id, locale, time_zone, due_at)
    SELECT n.kind, NEW.id, a.locale, a.time_zone, NEW.queued_at
    FROM notification_channels n CROSS JOIN admin a WHERE n.enabled = 1 AND a.id = 1;
END;

CREATE TRIGGER cancel_disabled_contract_reminders AFTER UPDATE OF enabled ON contract_reminder_settings
WHEN OLD.enabled = 1 AND NEW.enabled = 0
BEGIN
  DELETE FROM notification_outbox WHERE contract_reminder_id IS NOT NULL AND state = 'pending';
END;

-- Pending channels read the current quote and verify the schedule at delivery.
CREATE TRIGGER cancel_archived_contract_reminders AFTER UPDATE OF archived_at ON fixed_contracts
WHEN OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL
BEGIN
  DELETE FROM notification_outbox WHERE state = 'pending' AND contract_reminder_id IN (
    SELECT id FROM contract_renewal_reminders WHERE contract_id = NEW.id
  );
END;

CREATE TRIGGER cancel_linked_contract_reminders AFTER INSERT ON contract_charge_links
WHEN NEW.unlinked_at IS NULL
BEGIN
  DELETE FROM notification_outbox WHERE state = 'pending' AND contract_reminder_id = (
    SELECT id FROM contract_renewal_reminders WHERE contract_id = NEW.contract_id AND renewal_on = NEW.renewal_on
  );
END;
