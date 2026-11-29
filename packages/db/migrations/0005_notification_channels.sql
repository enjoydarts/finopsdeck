CREATE TABLE notification_channels (
  kind TEXT PRIMARY KEY CHECK (kind IN ('slack', 'discord')),
  revision TEXT NOT NULL,
  encrypted TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1) AND (blocked = 0 OR enabled = 0)),
  last_test_at INTEGER
);

CREATE TABLE notification_outbox (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES notification_channels(kind) ON DELETE CASCADE,
  alert_id TEXT REFERENCES alerts(id) ON DELETE CASCADE,
  locale TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed', 'unconfirmed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  lease_token TEXT
);
CREATE UNIQUE INDEX notification_alert_delivery ON notification_outbox(channel, alert_id) WHERE alert_id IS NOT NULL;
CREATE INDEX notification_outbox_due ON notification_outbox(due_at, id) WHERE state = 'pending';
CREATE INDEX notification_outbox_channel ON notification_outbox(channel, id DESC);
CREATE UNIQUE INDEX notification_pending_test ON notification_outbox(channel)
  WHERE state = 'pending' AND alert_id IS NULL;

CREATE TRIGGER enqueue_connection_failure AFTER INSERT ON alerts
WHEN NEW.kind = 'connection_failed' AND NEW.resolved_at IS NULL
BEGIN
  INSERT INTO notification_outbox (channel, alert_id, locale, time_zone, due_at)
    SELECT n.kind, NEW.id, a.locale, a.time_zone, COALESCE(unixepoch(NEW.created_at), unixepoch()) * 1000 FROM notification_channels n CROSS JOIN admin a
    WHERE n.enabled = 1 AND a.id = 1;
END;

-- A replaced, disabled or rejected destination must never inherit pending deliveries.
CREATE TRIGGER cancel_channel_deliveries AFTER UPDATE OF revision ON notification_channels
WHEN NEW.revision <> OLD.revision
BEGIN
  DELETE FROM notification_outbox WHERE channel = NEW.kind AND state = 'pending';
END;

-- Keep only the newest completed delivery per channel. Alert history lives in alerts.
CREATE TRIGGER compact_notification_history AFTER UPDATE OF state ON notification_outbox
WHEN NEW.state <> 'pending'
BEGIN
  DELETE FROM notification_outbox WHERE channel = NEW.channel AND state <> 'pending'
    AND id < (SELECT MAX(id) FROM notification_outbox WHERE channel = NEW.channel AND state <> 'pending');
END;

CREATE TRIGGER record_notification_test AFTER INSERT ON notification_outbox
WHEN NEW.alert_id IS NULL
BEGIN
  UPDATE notification_channels SET last_test_at = NEW.due_at WHERE kind = NEW.channel;
END;
