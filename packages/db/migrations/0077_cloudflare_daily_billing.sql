ALTER TABLE cost_anomaly_notification_settings ADD COLUMN cloudflare_daily_billing_enabled
  INTEGER NOT NULL DEFAULT 0 CHECK (cloudflare_daily_billing_enabled IN (0,1));

CREATE TABLE cloudflare_daily_billing_run (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  generation INTEGER NOT NULL,
  lease_token TEXT NOT NULL,
  charge_date TEXT NOT NULL CHECK (charge_date IS date(charge_date,'+0 days')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('running','recorded','no_data','partial','failed','canceled')),
  CHECK ((state = 'running') = (finished_at IS NULL))
);

-- A setting change cancels only the short lease owned by the optional billing read.
CREATE TRIGGER cancel_cloudflare_daily_billing_on_setting_change
AFTER UPDATE OF cloudflare_connection_id,cloudflare_daily_billing_enabled ON cost_anomaly_notification_settings
WHEN OLD.cloudflare_connection_id IS NOT NEW.cloudflare_connection_id
  OR (OLD.cloudflare_daily_billing_enabled = 1 AND NEW.cloudflare_daily_billing_enabled = 0)
BEGIN
  UPDATE connections SET lease_token=NULL,lease_until=NULL
    WHERE id=OLD.cloudflare_connection_id AND EXISTS (
      SELECT 1 FROM cloudflare_daily_billing_run r WHERE r.id=1 AND r.state='running'
        AND r.connection_id=connections.id AND r.generation=connections.generation AND r.lease_token=connections.lease_token
    );
  UPDATE cloudflare_daily_billing_run SET state='canceled',
    finished_at=MAX(started_at,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    WHERE id=1 AND state='running' AND connection_id=OLD.cloudflare_connection_id;
  UPDATE cost_anomaly_notification_settings SET cloudflare_daily_billing_enabled=0
    WHERE id=NEW.id AND cloudflare_connection_id IS NULL AND cloudflare_daily_billing_enabled=1;
END;
