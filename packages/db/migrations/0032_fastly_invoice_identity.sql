-- The invoice ID identifies the document even when its reported period or currency changes.
-- Keep the original observations and the latest derived ledger revision.
WITH candidates AS (
  SELECT r.rowid AS record_id,r.connection_id,r.mapping_version,r.source_revision,r.observed_at,r.source_record_key,
    json_extract(CASE WHEN json_valid(r.source_record_key) THEN r.source_record_key END,'$[1]') AS invoice
  FROM cost_records r JOIN connections c ON c.id = r.connection_id
  WHERE c.provider_id = 'fastly' AND r.metric_id = 'fastly.invoiced_amount'
    AND r.source_type = 'provider_api' AND r.mapping_version IN ('fastly/1','fastly/2')
), ranked AS (
  SELECT record_id,mapping_version,ROW_NUMBER() OVER (PARTITION BY connection_id,invoice
    ORDER BY (mapping_version = 'fastly/2') DESC,COALESCE(source_revision,observed_at) DESC,
      observed_at DESC,source_record_key DESC) AS revision
  FROM candidates WHERE invoice GLOB 'invoice/[0-9]*'
)
DELETE FROM cost_records WHERE rowid IN (SELECT record_id FROM ranked WHERE revision > 1 AND mapping_version = 'fastly/1');

UPDATE cost_records
SET resource_id = json_extract(source_record_key,'$[1]'),
  source_record_key = json_array(metric_id,json_extract(source_record_key,'$[1]')),
  source_revision = CASE WHEN source_revision <= observed_at THEN source_revision END,
  mapping_version = 'fastly/legacy_invoice',scope = 'resource',completeness = 'unknown'
WHERE mapping_version = 'fastly/1' AND metric_id = 'fastly.invoiced_amount' AND source_type = 'provider_api'
  AND json_extract(CASE WHEN json_valid(source_record_key) THEN source_record_key END,'$[1]') GLOB 'invoice/[0-9]*'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'fastly');
