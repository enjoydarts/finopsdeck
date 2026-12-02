-- Read only the dates selected for an account's Cloudflare billable-usage chart.
CREATE INDEX cost_records_cloudflare_chart_dates ON cost_records(connection_id, charge_period_start)
  WHERE source_type = 'provider_api' AND mapping_version = 'cloudflare/1'
    AND scope = 'account' AND grain = 'daily' AND billing_account_key IS NOT NULL;
