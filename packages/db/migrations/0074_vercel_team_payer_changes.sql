-- A verified parent payer supersedes older active team charges for the same report day.
CREATE INDEX cost_records_vercel_team_change_payer
  ON cost_records(billing_account_key, charge_period_start, observed_at DESC)
  WHERE mapping_version = 'vercel/team-payer-change';

CREATE INDEX cost_records_vercel_team_change_resource
  ON cost_records(resource_id, charge_period_start, observed_at DESC)
  WHERE mapping_version = 'vercel/team-payer-change';
