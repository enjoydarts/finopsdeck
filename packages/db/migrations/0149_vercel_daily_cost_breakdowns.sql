-- Optional dimensions belong to one accepted Pacific-day FOCUS BilledCost revision.
CREATE TABLE vercel_daily_cost_breakdowns (
  connection_id TEXT NOT NULL,
  source_record_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  billing_account_key TEXT NOT NULL,
  billed_cost TEXT NOT NULL,
  products TEXT CHECK (products IS NULL OR
    (length(CAST(products AS BLOB)) <= 16384 AND json_valid(products) AND json_type(products)='array' AND json_array_length(products) <= 128)),
  teams TEXT CHECK (teams IS NULL OR
    (length(CAST(teams AS BLOB)) <= 16384 AND json_valid(teams) AND json_type(teams)='array' AND json_array_length(teams) <= 128)),
  team_unallocated TEXT CHECK ((team_unallocated IS NULL) = (teams IS NULL) AND length(team_unallocated) <= 128),
  PRIMARY KEY (connection_id,source_record_key),
  FOREIGN KEY (connection_id,source_record_key) REFERENCES cost_records(connection_id,source_record_key) ON DELETE CASCADE
) WITHOUT ROWID;
