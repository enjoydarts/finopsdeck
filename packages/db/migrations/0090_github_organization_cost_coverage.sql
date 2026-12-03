-- Compare all App credentials and renamed organization keys with one payer/day range seek.
CREATE INDEX cost_records_github_organization_payer_day
  ON cost_records(billing_account_key,charge_period_start,observed_at DESC)
  WHERE metric_id='github.daily_metered_cost' AND source_type='provider_api'
    AND source_ref='https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization'
    AND billing_account_key IS NOT NULL AND scope='account' AND grain='daily';
