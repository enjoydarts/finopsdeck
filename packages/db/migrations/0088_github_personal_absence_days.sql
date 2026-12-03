-- Bound a selected credential's personal billing evidence scan to its requested UTC days.
CREATE INDEX cost_records_github_personal_absence_days
  ON cost_records(connection_id, charge_period_start, observed_at DESC)
  WHERE mapping_version = 'github/personal-absence';
