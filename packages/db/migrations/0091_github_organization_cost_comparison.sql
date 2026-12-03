-- Read both money and absence receipts for a selected GitHub App in each comparison period.
CREATE INDEX cost_records_github_organization_connection_day
  ON cost_records(connection_id,charge_period_start,observed_at)
  WHERE metric_id='github.daily_metered_cost' AND source_type='provider_api'
    AND source_ref='https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization'
    AND billing_account_key IS NOT NULL AND scope='account' AND grain='daily';
