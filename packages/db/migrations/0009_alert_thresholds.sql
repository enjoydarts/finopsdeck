CREATE TABLE quota_alert_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision TEXT NOT NULL,
  thresholds TEXT NOT NULL CHECK (json_valid(thresholds)),
  notify INTEGER NOT NULL CHECK (notify IN (0, 1))
);

INSERT INTO quota_alert_settings VALUES (1, 'initial', '[70,90,100]', 0);

CREATE TABLE budget_rules (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  coverage TEXT NOT NULL CHECK (coverage IN ('account', 'resource')),
  measurement TEXT NOT NULL CHECK (measurement IN ('daily', 'monthly')),
  threshold TEXT NOT NULL,
  notify INTEGER NOT NULL CHECK (notify IN (0, 1)),
  revision TEXT NOT NULL,
  PRIMARY KEY (connection_id, resource_id, metric_id, currency)
);

CREATE TABLE threshold_alerts (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('quota_threshold', 'budget_threshold')),
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL,
  amount TEXT NOT NULL,
  limit_value TEXT NOT NULL,
  threshold TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (connection_id, kind, resource_id, metric_id, currency, period_end, threshold)
);
CREATE INDEX threshold_alerts_history ON threshold_alerts((resolved_at IS NOT NULL), created_at DESC, id);
DROP INDEX alerts_history;
CREATE INDEX alerts_history ON alerts((resolved_at IS NOT NULL), created_at DESC, id);

-- Seek the latest provider revision of a complete billing bucket.
CREATE INDEX threshold_cost_history ON observations(
  connection_id, resource_id, metric_id, currency, coverage, period_start, period_end,
  COALESCE(provider_updated_at, observed_at) DESC, observed_at DESC
) WHERE kind = 'cost' AND source = 'api' AND quality = 'actual' AND completeness = 'complete' AND unit = 'money';

ALTER TABLE notification_outbox ADD COLUMN threshold_alert_id TEXT REFERENCES threshold_alerts(id) ON DELETE CASCADE
  CHECK (threshold_alert_id IS NULL OR alert_id IS NULL);
CREATE UNIQUE INDEX notification_threshold_delivery ON notification_outbox(channel, threshold_alert_id)
  WHERE threshold_alert_id IS NOT NULL;
DROP INDEX notification_pending_test;
CREATE UNIQUE INDEX notification_pending_test ON notification_outbox(channel)
  WHERE state = 'pending' AND alert_id IS NULL AND threshold_alert_id IS NULL;
DROP TRIGGER record_notification_test;
CREATE TRIGGER record_notification_test AFTER INSERT ON notification_outbox
WHEN NEW.alert_id IS NULL AND NEW.threshold_alert_id IS NULL
BEGIN
  UPDATE notification_channels SET last_test_at = NEW.due_at WHERE kind = NEW.channel;
END;

CREATE TRIGGER enqueue_threshold_alert AFTER INSERT ON threshold_alerts
WHEN NEW.resolved_at IS NULL
BEGIN
  INSERT INTO notification_outbox (channel, threshold_alert_id, locale, time_zone, due_at)
    SELECT n.kind, NEW.id, a.locale, a.time_zone, unixepoch(NEW.created_at) * 1000
    FROM notification_channels n CROSS JOIN admin a
    WHERE n.enabled = 1 AND a.id = 1 AND (
      (NEW.kind = 'quota_threshold' AND (SELECT notify FROM quota_alert_settings WHERE id = 1) = 1)
      OR (NEW.kind = 'budget_threshold' AND EXISTS (SELECT 1 FROM budget_rules r
        WHERE r.connection_id = NEW.connection_id AND r.resource_id = NEW.resource_id
          AND r.metric_id = NEW.metric_id AND r.currency = NEW.currency AND r.notify = 1))
    );
END;

CREATE TRIGGER cancel_resolved_threshold_delivery AFTER UPDATE OF resolved_at ON threshold_alerts
WHEN NEW.resolved_at IS NOT NULL AND OLD.resolved_at IS NULL
BEGIN
  DELETE FROM notification_outbox WHERE channel IN (SELECT kind FROM notification_channels)
    AND threshold_alert_id = NEW.id AND state = 'pending';
END;

CREATE TRIGGER close_removed_quota_thresholds AFTER UPDATE OF thresholds ON quota_alert_settings
WHEN NEW.thresholds <> OLD.thresholds
BEGIN
  UPDATE threshold_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE kind = 'quota_threshold' AND resolved_at IS NULL
      AND threshold NOT IN (SELECT CAST(value AS TEXT) FROM json_each(NEW.thresholds));
END;

CREATE TRIGGER cancel_disabled_quota_deliveries AFTER UPDATE OF notify ON quota_alert_settings
WHEN NEW.notify = 0 AND OLD.notify = 1
BEGIN
  DELETE FROM notification_outbox WHERE state = 'pending' AND threshold_alert_id IN
    (SELECT id FROM threshold_alerts WHERE kind = 'quota_threshold' AND resolved_at IS NULL);
END;

CREATE TRIGGER close_changed_budgets AFTER UPDATE OF threshold ON budget_rules
WHEN NEW.threshold <> OLD.threshold
BEGIN
  UPDATE threshold_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE kind = 'budget_threshold' AND connection_id = OLD.connection_id AND resource_id = OLD.resource_id
      AND metric_id = OLD.metric_id AND currency = OLD.currency AND threshold = OLD.threshold AND resolved_at IS NULL;
END;

CREATE TRIGGER cancel_disabled_budget_deliveries AFTER UPDATE OF notify ON budget_rules
WHEN NEW.notify = 0 AND OLD.notify = 1
BEGIN
  DELETE FROM notification_outbox WHERE state = 'pending' AND threshold_alert_id IN
    (SELECT id FROM threshold_alerts WHERE kind = 'budget_threshold' AND connection_id = OLD.connection_id
      AND resource_id = OLD.resource_id AND metric_id = OLD.metric_id AND currency = OLD.currency AND resolved_at IS NULL);
END;

CREATE TRIGGER close_removed_budgets AFTER DELETE ON budget_rules
BEGIN
  UPDATE threshold_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE kind = 'budget_threshold' AND connection_id = OLD.connection_id AND resource_id = OLD.resource_id
      AND metric_id = OLD.metric_id AND currency = OLD.currency AND resolved_at IS NULL;
END;
