-- Retain the provider amounts. The older collectors did not establish a complete day.
UPDATE cost_records SET reported_cost = COALESCE(reported_cost,billed_cost),
  billed_cost = NULL,effective_cost = NULL,list_cost = NULL,contracted_cost = NULL,focus_input_version = NULL,
  mapping_version = CASE metric_id WHEN 'brightdata.daily_cost' THEN 'brightdata/legacy_daily' ELSE 'aircloud/legacy_daily' END
WHERE ((metric_id = 'brightdata.daily_cost' AND mapping_version = 'brightdata/1')
    OR (metric_id = 'aircloud.daily_cost' AND mapping_version = 'aircloud/1'))
  AND source_type = 'provider_api'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id
    AND c.provider_id = substr(cost_records.metric_id,1,instr(cost_records.metric_id,'.')-1));
