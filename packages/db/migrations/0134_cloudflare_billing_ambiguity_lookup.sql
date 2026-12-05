CREATE INDEX cloudflare_ambiguous_day_by_payer
  ON cost_records(billing_account_key, reported_date, billing_currency, observed_at)
  WHERE mapping_version = 'cloudflare/ambiguous_daily';

CREATE INDEX cloudflare_ambiguous_cycle_by_connection
  ON cost_records(connection_id, billing_period_start, billing_currency, observed_at)
  WHERE mapping_version = 'cloudflare/ambiguous_cycle';
