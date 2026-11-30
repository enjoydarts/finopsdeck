CREATE TABLE cost_records (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  source_record_key TEXT NOT NULL,
  source_revision TEXT,
  mapping_version TEXT NOT NULL,
  focus_input_version TEXT,
  source_type TEXT NOT NULL CHECK (source_type IN ('native_focus','provider_api','estimate','manual')),
  source_ref TEXT NOT NULL,
  billing_account_key TEXT,
  billing_currency TEXT NOT NULL CHECK (length(billing_currency) = 3),
  billing_period_start TEXT,
  billing_period_end TEXT,
  charge_period_start TEXT,
  charge_period_end TEXT,
  billed_cost TEXT,
  effective_cost TEXT,
  list_cost TEXT,
  contracted_cost TEXT,
  reported_cost TEXT,
  estimated_cost TEXT,
  manual_cost TEXT,
  service_name TEXT,
  resource_id TEXT,
  metric_id TEXT NOT NULL,
  grain TEXT NOT NULL CHECK (grain IN ('daily','billing_cycle','month_to_date')),
  scope TEXT NOT NULL CHECK (scope IN ('account','resource')),
  completeness TEXT NOT NULL CHECK (completeness IN ('complete','partial','unknown')),
  observed_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, source_record_key),
  CHECK (charge_period_start IS NULL OR charge_period_end IS NULL OR charge_period_start < charge_period_end),
  CHECK (billing_period_start IS NULL OR billing_period_end IS NULL OR billing_period_start < billing_period_end),
  CHECK (source_type IN ('native_focus','provider_api') OR billed_cost IS NULL),
  CHECK (source_type <> 'native_focus' OR focus_input_version IS NOT NULL)
);
CREATE INDEX cost_records_scope ON cost_records(connection_id, resource_id, observed_at DESC);
CREATE INDEX cost_records_window ON cost_records(grain, charge_period_start, billing_period_start) WHERE billed_cost IS NOT NULL;

CREATE TABLE connection_capabilities (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  checked_at TEXT NOT NULL,
  report TEXT NOT NULL CHECK (json_valid(report))
);

-- Older Cloudflare snapshots did not retain which amount column supplied each row.
-- Keep that amount as a provider-reported value until a new collection confirms the axis.
WITH candidate AS (
  SELECT o.*, c.provider_id,
    CASE WHEN o.metric_id = 'upstash.monthly_cost' THEN 'month_to_date'
      WHEN c.provider_id = 'cloudflare' AND o.metric_id NOT LIKE 'cloudflare.daily_%' THEN 'billing_cycle'
      ELSE 'daily' END AS grain,
    ROW_NUMBER() OVER (
      PARTITION BY o.connection_id,o.metric_id,o.resource_id,o.currency,o.period_start,o.period_end
      ORDER BY COALESCE(o.provider_updated_at,o.observed_at) DESC,o.observed_at DESC
    ) AS version
  FROM observations o JOIN connections c ON c.id = o.connection_id
  WHERE o.kind = 'cost' AND o.unit = 'money' AND o.source = 'api' AND o.quality = 'actual' AND length(o.currency) = 3
    AND (o.metric_id IN ('openrouter.daily_inference_cost','upstash.previous_day_cost','upstash.monthly_cost')
      OR (c.provider_id = 'cloudflare' AND o.metric_id LIKE 'cloudflare.%_billed_usage_cost'))
)
INSERT INTO cost_records (
  connection_id,source_record_key,source_revision,mapping_version,source_type,source_ref,billing_currency,
  billing_period_start,billing_period_end,charge_period_start,charge_period_end,billed_cost,reported_cost,
  resource_id,service_name,metric_id,grain,scope,completeness,observed_at
)
SELECT connection_id,json_array(metric_id,resource_id,currency,period_start,period_end),provider_updated_at,
  provider_id || '/1','provider_api',
  CASE provider_id WHEN 'openrouter' THEN 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity'
    WHEN 'upstash' THEN 'https://upstash.com/docs/devops/developer-api/redis/get_database_stats'
    ELSE 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/' END,
  currency,
  CASE WHEN grain <> 'daily' THEN period_start END,
  CASE WHEN grain = 'month_to_date' THEN period_end END,
  CASE WHEN grain = 'daily' THEN period_start END,
  CASE WHEN grain = 'daily' THEN period_end END,
  CASE WHEN provider_id <> 'cloudflare' THEN value END,
  CASE WHEN provider_id = 'cloudflare' THEN value END,
  CASE WHEN coverage = 'resource' THEN resource_id END,
  CASE provider_id WHEN 'openrouter' THEN 'Inference' WHEN 'upstash' THEN 'Redis' END,
  metric_id,grain,coverage,completeness,observed_at
FROM candidate WHERE version = 1 AND (grain = 'billing_cycle' OR period_start < period_end);
