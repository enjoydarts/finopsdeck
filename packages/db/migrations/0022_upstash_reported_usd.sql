-- Restore currency for the Redis statistics fields. The separate configured
-- budget has its own API unit and is outside this correction.
UPDATE OR IGNORE observations SET currency = 'USD'
WHERE source = 'api' AND currency = '' AND metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost');
DELETE FROM observations
WHERE source = 'api' AND currency = '' AND metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost');

INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
  completeness,observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date)
SELECT connection_id,resource_id,metric_id,kind,value,unit,'USD',source,quality,coverage,completeness,
  observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date
FROM metric_current
WHERE source = 'api' AND currency = '' AND metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost')
ON CONFLICT (connection_id,resource_id,metric_id,currency) DO UPDATE SET
  kind = excluded.kind, value = excluded.value, unit = excluded.unit, source = excluded.source, quality = excluded.quality,
  coverage = excluded.coverage, completeness = excluded.completeness, observed_at = excluded.observed_at,
  period_start = excluded.period_start, period_end = excluded.period_end, provider_updated_at = excluded.provider_updated_at,
  reset_at = excluded.reset_at, reported_date = excluded.reported_date
WHERE excluded.observed_at > metric_current.observed_at;

DELETE FROM metric_current
WHERE source = 'api' AND currency = '' AND metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost');

UPDATE cost_records SET mapping_version = 'upstash/2', reported_cost = COALESCE(reported_cost,billed_cost), billed_cost = NULL
WHERE mapping_version IN ('upstash/1','upstash/unclassified') AND source_type = 'provider_api'
  AND metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost')
  AND EXISTS (SELECT 1 FROM connections WHERE connections.id = cost_records.connection_id AND provider_id = 'upstash');

-- Backfill samples collected while the ledger mapping was disabled.
WITH latest AS (
  SELECT o.*, ROW_NUMBER() OVER (
    PARTITION BY o.connection_id,o.resource_id,o.metric_id,o.period_start,o.period_end
    ORDER BY COALESCE(o.provider_updated_at,o.observed_at) DESC,o.observed_at DESC
  ) AS revision
  FROM observations o JOIN connections c ON c.id = o.connection_id
  WHERE c.provider_id = 'upstash' AND o.currency = 'USD' AND o.source = 'api'
    AND o.kind = 'cost' AND o.unit = 'money' AND o.quality = 'actual' AND o.coverage = 'resource'
    AND o.period_start < o.period_end
    AND o.metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost')
)
INSERT INTO cost_records (connection_id,source_record_key,source_revision,mapping_version,source_type,source_ref,
  billing_currency,billing_period_start,billing_period_end,charge_period_start,charge_period_end,
  reported_cost,service_name,resource_id,metric_id,grain,scope,completeness,observed_at)
SELECT connection_id,json_array(metric_id,resource_id,currency,period_start,period_end),provider_updated_at,
  'upstash/2','provider_api','https://upstash.com/docs/devops/developer-api/redis/get_database_stats',
  currency,CASE WHEN metric_id = 'upstash.monthly_cost' THEN period_start END,
  CASE WHEN metric_id = 'upstash.monthly_cost' THEN period_end END,
  CASE WHEN metric_id = 'upstash.previous_day_cost' THEN period_start END,
  CASE WHEN metric_id = 'upstash.previous_day_cost' THEN period_end END,
  value,'Redis',resource_id,metric_id,CASE WHEN metric_id = 'upstash.monthly_cost' THEN 'month_to_date' ELSE 'daily' END,
  coverage,completeness,observed_at
FROM latest WHERE revision = 1
ON CONFLICT (connection_id,source_record_key) DO UPDATE SET
  source_revision = excluded.source_revision, reported_cost = excluded.reported_cost,
  billed_cost = NULL, mapping_version = excluded.mapping_version,
  completeness = excluded.completeness, observed_at = excluded.observed_at
WHERE COALESCE(excluded.source_revision,excluded.observed_at) > COALESCE(cost_records.source_revision,cost_records.observed_at)
  OR (COALESCE(excluded.source_revision,excluded.observed_at) = COALESCE(cost_records.source_revision,cost_records.observed_at)
    AND excluded.observed_at > cost_records.observed_at);

UPDATE connection_capabilities SET report = json_set(report,'$.billing','supported')
WHERE EXISTS (
  SELECT 1 FROM metric_current m WHERE m.connection_id = connection_capabilities.connection_id
    AND m.currency = 'USD' AND m.source = 'api' AND m.metric_id IN ('upstash.monthly_cost','upstash.previous_day_cost')
);
