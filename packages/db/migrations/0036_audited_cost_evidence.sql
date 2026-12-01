-- Keep the original readings. Recollection with the audited contract is required to publish the derived amounts.
UPDATE cost_records SET billed_cost = NULL,effective_cost = NULL,contracted_cost = NULL,list_cost = NULL,
  focus_input_version = NULL,reported_cost = COALESCE(reported_cost,billed_cost),
  mapping_version = CASE metric_id
    WHEN 'heroku.invoice_total' THEN 'heroku/legacy_invoice'
    WHEN 'novita.invoice_payable' THEN 'novita/legacy_payable'
    ELSE 'atlas_cloud/legacy_daily'
  END
WHERE source_type = 'provider_api'
  AND ((metric_id = 'heroku.invoice_total' AND mapping_version = 'heroku/1')
    OR (metric_id = 'novita.invoice_payable' AND mapping_version = 'novita/1')
    OR (metric_id = 'atlas_cloud.daily_model_cost' AND mapping_version = 'atlas_cloud/1'))
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id
    AND c.provider_id = substr(cost_records.metric_id,1,instr(cost_records.metric_id,'.') - 1));

CREATE INDEX novita_invoice_revisions ON cost_records(source_record_key,observed_at DESC)
  WHERE metric_id = 'novita.invoice_gross';
