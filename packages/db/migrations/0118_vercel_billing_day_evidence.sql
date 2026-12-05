-- The OR predicate also supports the previous Worker's mapping_version equality lookup.
DROP INDEX cost_records_vercel_team_change_payer;
DROP INDEX cost_records_vercel_team_change_resource;

CREATE INDEX vercel_billing_day_marker_payer
  ON cost_records(billing_account_key,charge_period_start,observed_at DESC)
  WHERE mapping_version='vercel/team-payer-change' OR mapping_version='vercel/empty-report';

CREATE INDEX vercel_billing_day_marker_resource
  ON cost_records(resource_id,charge_period_start,observed_at DESC)
  WHERE mapping_version='vercel/team-payer-change' OR mapping_version='vercel/empty-report';

CREATE INDEX vercel_comparison_connection_day
  ON cost_records(connection_id,charge_period_start,observed_at)
  WHERE metric_id='vercel.daily_billed_cost' AND mapping_version='vercel/2';

CREATE INDEX vercel_comparison_payer_day
  ON cost_records(billing_account_key,charge_period_start,observed_at)
  WHERE metric_id='vercel.daily_billed_cost' AND mapping_version='vercel/2';

CREATE INDEX vercel_comparison_marker_scopes
  ON cost_records(connection_id,charge_period_start,billing_account_key,observed_at)
  WHERE mapping_version='vercel/team-payer-change' OR mapping_version='vercel/empty-report';
