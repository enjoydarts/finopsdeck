-- The first Vercel collector requested UTC-midnight buckets. Keep all original
-- amounts, source keys, FOCUS fields and timestamps for inspection. New
-- verified Pacific-day reports have their own period keys and mapping version.
UPDATE cost_records SET mapping_version = 'vercel/legacy_utc_day'
WHERE metric_id = 'vercel.daily_billed_cost' AND mapping_version = 'vercel/1'
  AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'vercel');
