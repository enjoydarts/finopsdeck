-- The raw observations keep earlier versions. Keep the latest ledger total per queried month.
WITH issued_revisions AS (
  SELECT m.rowid, ROW_NUMBER() OVER (
    PARTITION BY m.connection_id, json_extract(m.source_record_key, '$[1]'), m.billing_currency, substr(m.billing_period_start, 1, 7)
    ORDER BY COALESCE(m.source_revision, m.observed_at) DESC, m.observed_at DESC, m.source_record_key DESC
  ) AS revision
  FROM cost_records m JOIN connections c ON c.id = m.connection_id
  WHERE c.provider_id = 'mongodb_atlas' AND m.mapping_version = 'mongodb_atlas/1' AND m.source_type = 'provider_api'
    AND m.metric_id = 'mongodb_atlas.issued_charges' AND m.billing_period_start IS NOT NULL AND json_valid(m.source_record_key)
)
DELETE FROM cost_records WHERE rowid IN (SELECT rowid FROM issued_revisions WHERE revision > 1);

UPDATE cost_records
SET reported_cost = COALESCE(reported_cost, billed_cost), billed_cost = NULL, mapping_version = 'mongodb_atlas/2',
  source_record_key = CASE WHEN billing_period_start IS NOT NULL AND json_valid(source_record_key)
    THEN json_array(metric_id, json_extract(source_record_key, '$[1]'), billing_currency, substr(billing_period_start, 1, 7), NULL)
    ELSE source_record_key END
WHERE mapping_version = 'mongodb_atlas/1' AND source_type = 'provider_api' AND metric_id = 'mongodb_atlas.issued_charges'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'mongodb_atlas');

-- Old reads used the collection instant as the end of invoices with an omitted end date.
UPDATE cost_records
SET billing_period_end = CASE WHEN billing_period_end = observed_at THEN NULL ELSE billing_period_end END,
  mapping_version = 'mongodb_atlas/2'
WHERE mapping_version = 'mongodb_atlas/1' AND source_type = 'provider_api' AND metric_id = 'mongodb_atlas.pending_charges'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'mongodb_atlas');
