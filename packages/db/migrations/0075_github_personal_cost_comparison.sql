CREATE INDEX cost_records_github_personal_charge_days
  ON cost_records(connection_id,charge_period_start,observed_at DESC)
  WHERE metric_id = 'github.daily_metered_cost' AND source_type = 'provider_api'
    AND scope = 'account' AND grain = 'daily' AND resource_id IS NULL;

CREATE INDEX cost_records_github_personal_charge_payer
  ON cost_records(billing_account_key,charge_period_start,observed_at DESC)
  WHERE metric_id = 'github.daily_metered_cost' AND source_type = 'provider_api'
    AND scope = 'account' AND grain = 'daily' AND resource_id IS NULL
    AND mapping_version = 'github/1'
    AND source_ref = 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-a-user';

-- Only the product totals matching a retained ledger revision are used for a comparison.
CREATE TABLE github_cost_product_receipts (
  connection_id TEXT NOT NULL,
  source_record_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  details TEXT NOT NULL CHECK (
    length(CAST(details AS BLOB)) <= 16384 AND json_valid(details)
    AND json_type(details) = 'array' AND json_array_length(details) <= 128
  ),
  PRIMARY KEY (connection_id,source_record_key),
  FOREIGN KEY (connection_id,source_record_key)
    REFERENCES cost_records(connection_id,source_record_key) ON DELETE CASCADE
) WITHOUT ROWID;
