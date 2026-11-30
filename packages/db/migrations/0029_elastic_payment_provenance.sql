-- Elastic billing history exposes the payment currency for these records.
UPDATE cost_records
SET reported_cost = COALESCE(reported_cost, billed_cost), billed_cost = NULL, mapping_version = 'elastic_cloud/2',
  source_ref = 'https://www.elastic.co/docs/api/cloud-billing/operation/operation-gethistoryv1'
WHERE mapping_version = 'elastic_cloud/1' AND source_type = 'provider_api'
  AND metric_id = 'elastic_cloud.paid_invoice_total' AND billed_cost IS NOT NULL
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'elastic_cloud');
