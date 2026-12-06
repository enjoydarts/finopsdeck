-- Comparison checks witness receipts by tenancy and charge day without scanning
-- the daily ledgers of unrelated OCI connections.
CREATE INDEX oci_comparison_peer_by_payer_day
  ON cost_records(billing_account_key,charge_period_start,observed_at,connection_id)
  WHERE metric_id='oci.daily_cost' AND resource_id IS NULL AND source_type='provider_api' AND scope='account' AND grain='daily';
