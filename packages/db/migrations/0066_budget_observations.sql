-- One collection-time assessment per saved rule. A subsequent history backfill
-- can revise an earlier daily bucket; the next eligible snapshot recalculates it.
CREATE TABLE budget_observations (
  connection_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  generation INTEGER NOT NULL,
  coverage TEXT NOT NULL,
  measurement TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  amount TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  point_value TEXT NOT NULL,
  point_period_start TEXT NOT NULL,
  point_period_end TEXT NOT NULL,
  point_provider_updated_at TEXT,
  PRIMARY KEY (connection_id, resource_id, metric_id, currency),
  FOREIGN KEY (connection_id, resource_id, metric_id, currency)
    REFERENCES budget_rules(connection_id, resource_id, metric_id, currency) ON DELETE CASCADE
) WITHOUT ROWID;
