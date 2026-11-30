-- A document's issue or posting month does not establish its service or billing period.
-- Keep the original observation rows and the legacy totals as reported amounts.
UPDATE cost_records
SET reported_cost = COALESCE(reported_cost,billed_cost),billed_cost = NULL,
  billing_period_start = NULL,billing_period_end = NULL,
  mapping_version = CASE metric_id WHEN 'leaseweb.monthly_invoice_total' THEN 'leaseweb/legacy_issue_month'
    ELSE 'ionos_cloud/legacy_posting_month' END
WHERE source_type = 'provider_api'
  AND ((mapping_version = 'leaseweb/1' AND metric_id = 'leaseweb.monthly_invoice_total' AND EXISTS (
    SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'leaseweb'))
  OR (mapping_version = 'ionos_cloud/1' AND metric_id = 'ionos_cloud.monthly_invoice_total' AND EXISTS (
    SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'ionos_cloud')));

-- UpCloud's closed monthly usage summary supplies a usage window and no invoice period.
-- A replacement account-month report can correct its currency.
WITH ranked AS (
  SELECT r.rowid AS record_id, ROW_NUMBER() OVER (PARTITION BY r.connection_id,r.billing_period_start,r.billing_period_end
    ORDER BY r.observed_at DESC,r.source_record_key DESC) AS revision
  FROM cost_records r JOIN connections c ON c.id = r.connection_id
  WHERE r.mapping_version = 'upcloud/1' AND r.source_type = 'provider_api' AND r.metric_id = 'upcloud.monthly_usage_cost'
    AND c.provider_id = 'upcloud'
)
DELETE FROM cost_records WHERE rowid IN (SELECT record_id FROM ranked WHERE revision > 1);

UPDATE cost_records
SET charge_period_start = billing_period_start,charge_period_end = billing_period_end,
  source_record_key = json_array(metric_id,'account',billing_period_start,billing_period_end),
  billing_period_start = NULL,billing_period_end = NULL,mapping_version = 'upcloud/2'
WHERE mapping_version = 'upcloud/1' AND source_type = 'provider_api' AND metric_id = 'upcloud.monthly_usage_cost'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'upcloud');
