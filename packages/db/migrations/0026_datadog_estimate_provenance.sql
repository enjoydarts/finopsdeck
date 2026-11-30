UPDATE cost_records
SET grain = 'month_to_date',
    source_ref = 'https://docs.datadoghq.com/api/latest/usage-metering/get-estimated-cost-across-your-account/'
WHERE metric_id = 'datadog.estimated_cost'
  AND source_type = 'estimate' AND estimated_cost IS NOT NULL
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'datadog');
