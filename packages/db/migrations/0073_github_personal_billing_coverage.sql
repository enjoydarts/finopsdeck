-- Personal billing absence receipts coexist with the original monetary evidence.
CREATE INDEX cost_records_github_personal_absence_payer
  ON cost_records(billing_account_key, charge_period_start, observed_at DESC)
  WHERE mapping_version = 'github/personal-absence';

CREATE INDEX cost_records_github_personal_absence_resource
  ON cost_records(resource_id, charge_period_start, observed_at DESC)
  WHERE mapping_version = 'github/personal-absence';
