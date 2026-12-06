-- Product funding belongs to a single accepted revision of the Shanghai organization bill.
CREATE TABLE moonshot_daily_product_receipts (
  connection_id TEXT NOT NULL,
  source_record_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  billing_account_key TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency IN ('USD','CNY')),
  reported_date TEXT NOT NULL,
  charge_period_start TEXT NOT NULL,
  charge_period_end TEXT NOT NULL,
  reported_cost TEXT NOT NULL,
  proof TEXT CHECK (proof IS NULL OR (length(CAST(proof AS BLOB))<=16384 AND json_valid(proof)
    AND json_type(proof)='object' AND json_type(proof,'$.products') IS 'array' AND json_array_length(proof,'$.products')<=128)),
  PRIMARY KEY (connection_id,source_record_key),
  FOREIGN KEY (connection_id,source_record_key) REFERENCES cost_records(connection_id,source_record_key) ON DELETE CASCADE
) WITHOUT ROWID;
