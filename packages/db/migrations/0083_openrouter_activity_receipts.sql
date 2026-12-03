CREATE TABLE openrouter_activity_receipts (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  charge_date TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  credit_amount TEXT,
  breakdowns TEXT CHECK (breakdowns IS NULL OR (
    length(CAST(breakdowns AS BLOB)) <= 16384 AND json_valid(breakdowns) AND json_type(breakdowns) = 'array'
  )),
  PRIMARY KEY (connection_id, charge_date)
) WITHOUT ROWID;
