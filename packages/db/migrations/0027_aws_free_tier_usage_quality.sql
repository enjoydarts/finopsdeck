UPDATE metric_current
SET quality = 'estimated'
WHERE source = 'api' AND quality = 'actual' AND metric_id IN ('aws.free_tier_used','aws.free_tier_remaining')
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = metric_current.connection_id AND c.provider_id = 'aws');

UPDATE observations
SET quality = 'estimated'
WHERE source = 'api' AND quality = 'actual' AND metric_id IN ('aws.free_tier_used','aws.free_tier_remaining')
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = observations.connection_id AND c.provider_id = 'aws');
