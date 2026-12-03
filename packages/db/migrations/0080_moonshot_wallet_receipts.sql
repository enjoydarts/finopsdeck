CREATE TABLE moonshot_wallet_receipts (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  billing_account_key TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency IN ('USD','CNY')),
  observed_at TEXT NOT NULL,
  latest_bill_day TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX moonshot_bill_peer_revision ON cost_records(source_record_key,observed_at)
  WHERE metric_id='moonshot.daily_billed_fee' AND mapping_version IN ('moonshot/1','moonshot/empty_daily_bill');
CREATE INDEX moonshot_bill_observation ON cost_records(connection_id,reported_date,billing_currency,observed_at)
  WHERE metric_id='moonshot.daily_billed_fee' AND mapping_version IN ('moonshot/1','moonshot/empty_daily_bill');
