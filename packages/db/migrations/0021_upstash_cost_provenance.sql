-- Preserve source values and dates. The Redis API does not declare the currency
-- and scale of these read fields, so keep them outside monetary totals.
INSERT OR IGNORE INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
  completeness,observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date)
SELECT connection_id,resource_id,metric_id,kind,value,unit,'',source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
FROM observations
WHERE metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost','upstash.monthly_budget') AND currency = 'USD';

DELETE FROM observations
WHERE metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost','upstash.monthly_budget') AND currency = 'USD';

INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
  completeness,observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date)
SELECT connection_id,resource_id,metric_id,kind,value,unit,'',source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
FROM metric_current
WHERE metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost','upstash.monthly_budget') AND currency = 'USD'
ON CONFLICT (connection_id,resource_id,metric_id,currency) DO UPDATE SET
  kind = excluded.kind, value = excluded.value, unit = excluded.unit, source = excluded.source, quality = excluded.quality,
  coverage = excluded.coverage, completeness = excluded.completeness, observed_at = excluded.observed_at,
  period_start = excluded.period_start, period_end = excluded.period_end, provider_updated_at = excluded.provider_updated_at,
  reset_at = excluded.reset_at, reported_date = excluded.reported_date
WHERE excluded.observed_at > metric_current.observed_at;

DELETE FROM metric_current
WHERE metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost','upstash.monthly_budget') AND currency = 'USD';

UPDATE cost_records
SET reported_cost = COALESCE(reported_cost,billed_cost),
    billed_cost = NULL,
    mapping_version = 'upstash/unclassified'
WHERE mapping_version = 'upstash/1'
  AND source_type = 'provider_api'
  AND metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost')
  AND EXISTS (SELECT 1 FROM connections WHERE connections.id = cost_records.connection_id AND provider_id = 'upstash');

UPDATE connection_capabilities
SET report = json_set(report,'$.billing','unknown')
WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'upstash');
