-- Legacy activity reads did not establish that the key could read the whole account.
UPDATE cost_records
SET reported_cost = COALESCE(reported_cost, billed_cost), billed_cost = NULL, completeness = 'unknown',
  mapping_version = 'openrouter/scope_pending',
  source_ref = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint'
WHERE mapping_version = 'openrouter/1' AND source_type = 'provider_api' AND metric_id = 'openrouter.daily_inference_cost'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'openrouter');

UPDATE observations SET completeness = 'unknown'
WHERE source = 'api' AND metric_id GLOB 'openrouter.daily_*' AND completeness = 'complete'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = observations.connection_id AND c.provider_id = 'openrouter');

UPDATE metric_current SET completeness = 'unknown'
WHERE source = 'api' AND metric_id GLOB 'openrouter.daily_*' AND completeness = 'complete'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = metric_current.connection_id AND c.provider_id = 'openrouter');
