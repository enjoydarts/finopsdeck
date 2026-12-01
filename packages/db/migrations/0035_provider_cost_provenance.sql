-- These older ledger rows describe cycle usage snapshots or the day documents were issued.
-- Leave original observations intact and remove inferred invoice and service-period provenance.
UPDATE cost_records SET reported_cost = COALESCE(reported_cost,billed_cost),
  billed_cost = NULL,effective_cost = NULL,list_cost = NULL,contracted_cost = NULL,focus_input_version = NULL,
  billing_period_start = NULL,billing_period_end = NULL,charge_period_start = NULL,charge_period_end = NULL,
  grain = 'billing_cycle',mapping_version = 'apify/legacy_cycle_snapshot'
WHERE metric_id = 'apify.monthly_usage_cost' AND mapping_version = 'apify/1' AND source_type = 'provider_api'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'apify');

UPDATE cost_records SET reported_cost = COALESCE(reported_cost,billed_cost),
  billed_cost = NULL,effective_cost = NULL,list_cost = NULL,contracted_cost = NULL,focus_input_version = NULL,
  billing_period_start = NULL,billing_period_end = NULL,charge_period_start = NULL,charge_period_end = NULL,
  grain = 'billing_cycle',mapping_version = 'dnsimple/legacy_issue_day'
WHERE metric_id = 'dnsimple.daily_issued_charges' AND mapping_version = 'dnsimple/1' AND source_type = 'provider_api'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = cost_records.connection_id AND c.provider_id = 'dnsimple');

-- The former outstanding-amount observation actually described a wallet payment.
-- Keep the history value for traceability and hide the mislabeled current amount.
UPDATE metric_current SET quality = 'unavailable',completeness = 'unknown'
WHERE metric_id = 'dnsimple.daily_outstanding' AND source = 'api'
  AND EXISTS (SELECT 1 FROM connections c WHERE c.id = metric_current.connection_id AND c.provider_id = 'dnsimple');

-- Current rows must use the same metric kinds as future collections. Raw history remains available.
UPDATE metric_current SET kind = 'gauge'
WHERE metric_id IN ('apify.monthly_usage_cost','apify.daily_service_cost','dnsimple.daily_issued_charges','dnsimple.daily_product_charges')
  AND source = 'api' AND EXISTS (
    SELECT 1 FROM connections c WHERE c.id = metric_current.connection_id
      AND ((c.provider_id = 'apify' AND metric_current.metric_id LIKE 'apify.%') OR
           (c.provider_id = 'dnsimple' AND metric_current.metric_id LIKE 'dnsimple.%'))
  );
