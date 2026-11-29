CREATE TABLE balance_rules (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  threshold TEXT NOT NULL,
  notify INTEGER NOT NULL DEFAULT 0 CHECK (notify IN (0, 1)),
  active_alert_id TEXT REFERENCES alerts(id) ON DELETE SET NULL
);

CREATE TABLE balance_alert_details (
  alert_id TEXT PRIMARY KEY REFERENCES alerts(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount TEXT NOT NULL,
  threshold TEXT NOT NULL
);

-- This trigger runs after metric_current is written in the same collection batch.
CREATE TRIGGER record_low_balance AFTER INSERT ON alerts
WHEN NEW.kind = 'low_balance' AND NEW.resolved_at IS NULL
BEGIN
  INSERT INTO balance_alert_details (alert_id, resource_id, metric_id, currency, amount, threshold)
    SELECT NEW.id, r.resource_id, r.metric_id, r.currency, m.value, r.threshold
    FROM balance_rules r JOIN metric_current m USING (connection_id, resource_id, metric_id, currency)
    WHERE r.connection_id = NEW.connection_id AND m.observed_at = NEW.created_at
      AND m.kind = 'balance' AND m.source = 'api' AND m.unit = 'money' AND m.quality = 'actual';

  UPDATE balance_rules SET active_alert_id = NEW.id WHERE connection_id = NEW.connection_id
    AND EXISTS (SELECT 1 FROM balance_alert_details WHERE alert_id = NEW.id);

  INSERT INTO notification_outbox (channel, alert_id, locale, time_zone, due_at)
    SELECT n.kind, NEW.id, a.locale, a.time_zone, unixepoch(NEW.created_at) * 1000
    FROM notification_channels n CROSS JOIN admin a CROSS JOIN balance_rules r
    WHERE n.enabled = 1 AND a.id = 1 AND r.connection_id = NEW.connection_id
      AND r.active_alert_id = NEW.id AND r.notify = 1;
END;

CREATE TRIGGER close_replaced_balance_rule AFTER UPDATE OF revision ON balance_rules
WHEN OLD.revision <> NEW.revision AND OLD.active_alert_id IS NOT NULL
BEGIN
  UPDATE alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = OLD.active_alert_id AND resolved_at IS NULL;
END;

CREATE TRIGGER close_removed_balance_rule AFTER DELETE ON balance_rules
WHEN OLD.active_alert_id IS NOT NULL
BEGIN
  UPDATE alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = OLD.active_alert_id AND resolved_at IS NULL;
END;

-- Dismissal and recovery cancel unsent warnings. Only recovery rearms the rule.
CREATE TRIGGER cancel_resolved_balance_delivery AFTER UPDATE OF resolved_at ON alerts
WHEN NEW.kind = 'low_balance' AND NEW.resolved_at IS NOT NULL AND OLD.resolved_at IS NULL
BEGIN
  DELETE FROM notification_outbox WHERE channel IN (SELECT kind FROM notification_channels)
    AND alert_id = NEW.id AND state = 'pending';
END;
