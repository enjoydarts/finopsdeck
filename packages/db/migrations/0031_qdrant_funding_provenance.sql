-- Older Qdrant drawdown observations inferred a currency from the usage breakdown.
UPDATE metric_current
SET quality = 'unavailable', completeness = 'unknown'
WHERE source = 'api' AND metric_id = 'qdrant.monthly_prepaid_credits_used'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = metric_current.connection_id AND c.provider_id = 'qdrant');

UPDATE observations
SET quality = 'unavailable', completeness = 'unknown'
WHERE source = 'api' AND metric_id = 'qdrant.monthly_prepaid_credits_used'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = observations.connection_id AND c.provider_id = 'qdrant');
