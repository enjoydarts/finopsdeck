-- User Data reports accumulated spending at read time without a closed charge period.
UPDATE observations
SET kind = 'gauge'
WHERE metric_id = 'dataforseo.daily_spend' AND kind = 'cost' AND source = 'api'
  AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'dataforseo');

UPDATE metric_current
SET kind = 'gauge'
WHERE metric_id = 'dataforseo.daily_spend' AND kind = 'cost' AND source = 'api'
  AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'dataforseo');

-- Earlier snapshots stored the same native Nano balance using the generic units label.
UPDATE observations
SET unit = 'xno'
WHERE metric_id = 'nanogpt.nano_balance' AND unit = 'units' AND source = 'api'
  AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'nanogpt');

UPDATE metric_current
SET unit = 'xno'
WHERE metric_id = 'nanogpt.nano_balance' AND unit = 'units' AND source = 'api'
  AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'nanogpt');
