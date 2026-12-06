-- Retain the verified organization that owned the budget and any alert it raised.
ALTER TABLE budget_rules ADD COLUMN source_account_key TEXT
  CHECK (source_account_key IS NULL OR (typeof(source_account_key) = 'text'
    AND length(source_account_key) = 64 AND length(CAST(source_account_key AS BLOB)) = 64
    AND source_account_key NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE threshold_alerts ADD COLUMN source_account_key TEXT
  CHECK (source_account_key IS NULL OR (typeof(source_account_key) = 'text'
    AND length(source_account_key) = 64 AND length(CAST(source_account_key AS BLOB)) = 64
    AND source_account_key NOT GLOB '*[^0-9a-f]*'));

CREATE UNIQUE INDEX moonshot_budget_connection ON budget_rules(connection_id)
  WHERE metric_id = 'moonshot.daily_billed_fee' AND resource_id = 'account';
CREATE INDEX threshold_alerts_source_account ON threshold_alerts(connection_id, source_account_key)
  WHERE source_account_key IS NOT NULL;
