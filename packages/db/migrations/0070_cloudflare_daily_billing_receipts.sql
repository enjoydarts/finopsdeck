-- A dated usage response has a different scope from a current-cycle snapshot.
-- Replace the entire partition, including a successful response without daily charges.
CREATE TABLE cloudflare_daily_billing_receipts (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  charge_date TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  billing_account_key TEXT,
  charges TEXT CHECK (charges IS NULL OR (
    length(CAST(charges AS BLOB)) <= 16384 AND json_valid(charges) AND json_type(charges) = 'array'
  )),
  PRIMARY KEY (connection_id, charge_date)
) WITHOUT ROWID;
