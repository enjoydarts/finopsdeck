CREATE TABLE cost_anomaly_progress (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  last_assessed_day TEXT,
  last_assessed_generation INTEGER,
  pending_day TEXT,
  pending_generation INTEGER,
  pending_token TEXT,
  pending_at TEXT,
  PRIMARY KEY (connection_id, metric_id, currency),
  CHECK ((last_assessed_day IS NULL) = (last_assessed_generation IS NULL)),
  CHECK (
    (pending_day IS NULL AND pending_generation IS NULL AND pending_token IS NULL AND pending_at IS NULL)
    OR (pending_day IS NOT NULL AND pending_generation IS NOT NULL AND pending_token IS NOT NULL
      AND pending_at IS NOT NULL AND (last_assessed_day IS NULL OR pending_day > last_assessed_day))
  )
);

CREATE INDEX cost_anomaly_pending_day ON cost_anomaly_progress(pending_day, connection_id) WHERE pending_token IS NOT NULL;

CREATE TABLE cost_anomaly_incidents (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  opened_day TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  opening_assessment TEXT NOT NULL CHECK (
    json_type(opening_assessment) = 'object'
    AND json_type(opening_assessment, '$.kind') IS 'text'
    AND (opening_assessment ->> '$.kind') IN ('new_spend', 'spike', 'sustained_increase')
    AND json_type(opening_assessment, '$.expected') IS 'text'
    AND json_type(opening_assessment, '$.observed') IS 'text'
  ),
  recovery_threshold TEXT NOT NULL CHECK (recovery_threshold = (opening_assessment ->> '$.expected')),
  last_anomaly_day TEXT NOT NULL CHECK (last_anomaly_day >= opened_day),
  healthy_days INTEGER NOT NULL DEFAULT 0 CHECK (healthy_days IN (0, 1, 2)),
  acknowledged_at TEXT CHECK (acknowledged_at >= opened_at),
  resolved_day TEXT,
  resolved_at TEXT,
  UNIQUE (connection_id, metric_id, currency, opened_day),
  CHECK (
    (resolved_day IS NULL AND resolved_at IS NULL AND healthy_days < 2)
    OR (resolved_day IS NOT NULL AND resolved_at IS NOT NULL AND healthy_days = 2
      AND resolved_day > last_anomaly_day AND resolved_at >= opened_at)
  )
);

CREATE UNIQUE INDEX cost_anomaly_active_series
  ON cost_anomaly_incidents(connection_id, metric_id, currency) WHERE resolved_at IS NULL;
CREATE INDEX cost_anomaly_recent
  ON cost_anomaly_incidents((resolved_at IS NOT NULL), opened_at DESC, id);
CREATE INDEX cost_anomaly_incident_history
  ON cost_anomaly_incidents((resolved_at IS NOT NULL), opened_at DESC, id);

CREATE TRIGGER cost_anomaly_opening_immutable
BEFORE UPDATE OF connection_id, metric_id, currency, opened_day, opened_at, opening_assessment, recovery_threshold
ON cost_anomaly_incidents
WHEN OLD.connection_id <> NEW.connection_id OR OLD.metric_id <> NEW.metric_id OR OLD.currency <> NEW.currency
  OR OLD.opened_day <> NEW.opened_day OR OLD.opened_at <> NEW.opened_at
  OR OLD.opening_assessment <> NEW.opening_assessment OR OLD.recovery_threshold <> NEW.recovery_threshold
BEGIN
  SELECT RAISE(ABORT, 'cost_anomaly_opening_immutable');
END;
