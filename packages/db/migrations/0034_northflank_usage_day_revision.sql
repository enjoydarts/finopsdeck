-- A Northflank billing customer reports one total and one currency for each closed usage day.
-- Collapse former currency-qualified ledger keys while retaining every underlying observation.
WITH ranked AS (
  SELECT r.rowid AS record_id, ROW_NUMBER() OVER (PARTITION BY r.connection_id,r.charge_period_start,r.charge_period_end
    ORDER BY r.observed_at DESC,r.rowid DESC) AS revision
  FROM cost_records r JOIN connections c ON c.id = r.connection_id
  WHERE r.metric_id = 'northflank.daily_cost' AND r.mapping_version = 'northflank/1' AND r.source_type = 'provider_api'
    AND r.scope = 'account' AND r.grain = 'daily' AND r.charge_period_start < r.charge_period_end AND c.provider_id = 'northflank'
)
DELETE FROM cost_records WHERE rowid IN (SELECT record_id FROM ranked WHERE revision > 1);

UPDATE cost_records SET source_record_key = json_array(metric_id,'account',charge_period_start,charge_period_end),
  mapping_version = 'northflank/2',source_revision = NULL
WHERE metric_id = 'northflank.daily_cost' AND mapping_version = 'northflank/1' AND source_type = 'provider_api'
  AND scope = 'account' AND grain = 'daily' AND charge_period_start < charge_period_end
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'northflank');
