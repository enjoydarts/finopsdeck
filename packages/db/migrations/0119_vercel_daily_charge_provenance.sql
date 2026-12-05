-- Previously collected sums did not retain the individual charge categories or classes.
-- Only a completed billing read can supply a classification for those days.
CREATE TABLE vercel_daily_charge_provenance (
  connection_id TEXT NOT NULL,
  source_record_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  billing_account_key TEXT NOT NULL,
  billed_cost TEXT NOT NULL,
  charge_kind TEXT NOT NULL CHECK (charge_kind IN ('usage','adjustment','non_usage','unclassified')),
  PRIMARY KEY (connection_id,source_record_key),
  FOREIGN KEY (connection_id,source_record_key) REFERENCES cost_records(connection_id,source_record_key) ON DELETE CASCADE
) WITHOUT ROWID;
