-- A source calendar date can be known even when its timezone and exact charge interval are unavailable.
ALTER TABLE cost_records ADD COLUMN reported_date TEXT;
CREATE INDEX cost_records_source_date ON cost_records(reported_date)
  WHERE reported_cost IS NOT NULL AND reported_date IS NOT NULL;

-- These overage counters describe the configured allowance, not a billed charge.
UPDATE metric_current SET kind = 'gauge'
WHERE metric_id = 'mistral.current_spend_against_limit' AND kind = 'cost' AND source = 'api'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = metric_current.connection_id AND c.provider_id = 'mistral');

UPDATE observations SET kind = 'gauge'
WHERE metric_id = 'mistral.current_spend_against_limit' AND kind = 'cost' AND source = 'api'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = observations.connection_id AND c.provider_id = 'mistral');

-- The existing observations already use these provider-native denominations.
UPDATE metric_current SET unit = CASE metric_id
  WHEN 'railway.daily_vcpu_minutes' THEN 'vcpu_minutes'
  WHEN 'railway.daily_egress_gb' THEN 'gigabytes'
  ELSE 'gb_minutes'
END WHERE unit = 'units' AND source = 'api'
  AND metric_id IN ('railway.daily_vcpu_minutes','railway.daily_egress_gb','railway.daily_memory_gb_minutes',
    'railway.daily_disk_gb_minutes','railway.daily_backup_gb_minutes')
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = metric_current.connection_id AND c.provider_id = 'railway');

UPDATE observations SET unit = CASE metric_id
  WHEN 'railway.daily_vcpu_minutes' THEN 'vcpu_minutes'
  WHEN 'railway.daily_egress_gb' THEN 'gigabytes'
  ELSE 'gb_minutes'
END WHERE unit = 'units' AND source = 'api'
  AND metric_id IN ('railway.daily_vcpu_minutes','railway.daily_egress_gb','railway.daily_memory_gb_minutes',
    'railway.daily_disk_gb_minutes','railway.daily_backup_gb_minutes')
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = observations.connection_id AND c.provider_id = 'railway');
