-- Preserve previously collected API analytics in the same reported axis as future collections.
WITH latest AS (
  SELECT o.*, c.provider_id, ROW_NUMBER() OVER (
    PARTITION BY o.connection_id,o.resource_id,o.metric_id,o.currency,o.period_start,o.period_end
    ORDER BY COALESCE(o.provider_updated_at,o.observed_at) DESC,o.observed_at DESC
  ) AS revision
  FROM observations o JOIN connections c ON c.id = o.connection_id
  WHERE c.provider_id IN ('anthropic','openai') AND o.metric_id = c.provider_id || '.daily_cost'
    AND o.source = 'api' AND o.quality = 'actual' AND o.kind = 'cost' AND o.unit = 'money' AND o.coverage = 'account'
    AND (c.provider_id <> 'anthropic' OR o.currency = 'USD') AND o.currency GLOB '[A-Z][A-Z][A-Z]'
    AND o.period_start = strftime('%Y-%m-%dT00:00:00.000Z',o.period_start)
    AND o.period_end = strftime('%Y-%m-%dT00:00:00.000Z',o.period_start,'+1 day')
    AND o.period_end <= o.observed_at
)
INSERT INTO cost_records (connection_id,source_record_key,source_revision,mapping_version,source_type,source_ref,billing_currency,
  charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
SELECT connection_id,json_array(metric_id,resource_id,currency,period_start,period_end),provider_updated_at,provider_id || '/1',
  'provider_api',CASE provider_id WHEN 'anthropic' THEN 'https://platform.claude.com/docs/en/api/beta/organization/analytics/cost/list'
    ELSE 'https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs' END,
  currency,period_start,period_end,value,metric_id,'daily','account',completeness,observed_at
FROM latest WHERE revision = 1
ON CONFLICT (connection_id,source_record_key) DO NOTHING;
