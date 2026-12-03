-- Retain a later completed report's omission without rewriting the reported-cost ledger.
CREATE TABLE openai_daily_cost_absences (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  charge_day TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, charge_day)
) WITHOUT ROWID;

CREATE INDEX cost_records_openai_charge_days ON cost_records(connection_id, charge_period_start, observed_at DESC)
WHERE metric_id = 'openai.daily_cost' AND source_type = 'provider_api'
  AND scope = 'account' AND grain = 'daily' AND resource_id IS NULL;
