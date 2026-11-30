CREATE TABLE observations_by_period (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('api','fixture')),
  quality TEXT NOT NULL,
  coverage TEXT NOT NULL,
  completeness TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  provider_updated_at TEXT,
  reset_at TEXT,
  reported_date TEXT
);

INSERT INTO observations_by_period (
  rowid, connection_id, resource_id, metric_id, kind, value, unit, currency, source, quality, coverage,
  completeness, observed_at, period_start, period_end, provider_updated_at, reset_at, reported_date
)
SELECT rowid, connection_id, resource_id, metric_id, kind, value, unit, currency, source, quality, coverage,
  completeness, observed_at, period_start, period_end, provider_updated_at, reset_at, reported_date
FROM observations;

DROP TABLE observations;
ALTER TABLE observations_by_period RENAME TO observations;

CREATE UNIQUE INDEX observations_snapshot_period ON observations (
  connection_id, resource_id, metric_id, currency, observed_at,
  COALESCE(period_start, ''), COALESCE(period_end, ''), COALESCE(reported_date, '')
);
CREATE INDEX observations_recent ON observations(observed_at DESC);
CREATE INDEX observations_by_connection_time ON observations(connection_id, observed_at DESC);
CREATE INDEX observations_by_kind_time ON observations(kind, observed_at DESC);
CREATE INDEX project_cost_cutoff ON observations(
  CASE WHEN period_end <= observed_at THEN strftime('%Y-%m-%dT%H:%M:%fZ', period_end, '-0.001 seconds')
       ELSE observed_at END
) WHERE kind = 'cost' AND source = 'api' AND quality = 'actual' AND currency <> '';
CREATE INDEX threshold_cost_history ON observations(
  connection_id, resource_id, metric_id, currency, coverage, period_start, period_end,
  COALESCE(provider_updated_at, observed_at) DESC, observed_at DESC
) WHERE kind = 'cost' AND source = 'api' AND quality = 'actual' AND completeness = 'complete' AND unit = 'money';
