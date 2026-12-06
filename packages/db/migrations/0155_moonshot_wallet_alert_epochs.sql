ALTER TABLE balance_alert_details ADD COLUMN payer_checkpoint_at TEXT;

-- An existing receipt can verify a legacy episode only at the episode's own sample.
WITH verified_openings AS (
  SELECT d.alert_id,p.observed_at AS checkpoint
  FROM balance_rules r JOIN balance_alert_details d ON d.alert_id=r.active_alert_id
  JOIN alerts a ON a.id=d.alert_id AND a.connection_id=r.connection_id AND a.kind='low_balance'
  JOIN connections c ON c.id=r.connection_id AND c.provider_id='moonshot'
  JOIN moonshot_forecast_payers p ON p.connection_id=c.id AND p.currency=d.currency
  JOIN moonshot_wallet_receipts w ON w.connection_id=c.id AND w.generation=c.generation
    AND w.billing_account_key=p.billing_account_key AND w.currency=p.currency
    AND w.observed_at=a.created_at AND w.observed_at>=p.observed_at
  WHERE d.resource_id='account' AND d.metric_id='moonshot.admin_available_balance'
)
UPDATE balance_alert_details AS d
SET payer_checkpoint_at=(SELECT checkpoint FROM verified_openings WHERE alert_id=d.alert_id)
WHERE d.alert_id IN (SELECT alert_id FROM verified_openings);

-- Use a later checkpoint as the recorded transition. Where it cannot date the
-- retirement, record when the migration closes the episode.
WITH stale_openings AS MATERIALIZED (
  SELECT a.id,CASE WHEN p.observed_at>a.created_at THEN p.observed_at
    ELSE MAX(a.created_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) END AS retirement
  FROM balance_rules r JOIN balance_alert_details d ON d.alert_id=r.active_alert_id
  JOIN alerts a ON a.id=d.alert_id AND a.connection_id=r.connection_id AND a.kind='low_balance'
  JOIN connections c ON c.id=r.connection_id AND c.provider_id='moonshot'
  JOIN moonshot_forecast_payers p ON p.connection_id=c.id
  WHERE a.resolved_at IS NULL AND d.resource_id='account' AND d.metric_id='moonshot.admin_available_balance'
    AND d.payer_checkpoint_at IS NOT p.observed_at
)
UPDATE alerts AS a SET resolved_at=(SELECT retirement FROM stale_openings WHERE id=a.id)
WHERE a.id IN (SELECT id FROM stale_openings);

UPDATE balance_rules AS r SET active_alert_id=NULL
WHERE r.active_alert_id IN (
  SELECT d.alert_id FROM balance_alert_details d
  JOIN alerts a ON a.id=d.alert_id AND a.connection_id=r.connection_id AND a.kind='low_balance'
  JOIN connections c ON c.id=r.connection_id AND c.provider_id='moonshot'
  JOIN moonshot_forecast_payers p ON p.connection_id=c.id
  WHERE d.alert_id=r.active_alert_id AND d.resource_id='account' AND d.metric_id='moonshot.admin_available_balance'
    AND d.payer_checkpoint_at IS NOT p.observed_at
);

-- The collector updates the payer before replacing the exact legacy wallet receipt.
CREATE TRIGGER adopt_moonshot_wallet_alert_epoch AFTER INSERT ON moonshot_forecast_payers
WHEN EXISTS (SELECT 1 FROM connections WHERE id=NEW.connection_id AND provider_id='moonshot')
BEGIN
  UPDATE balance_alert_details SET payer_checkpoint_at=NEW.observed_at
  WHERE resource_id='account' AND metric_id='moonshot.admin_available_balance' AND currency=NEW.currency
    AND alert_id IN (
      SELECT a.id FROM balance_rules r JOIN alerts a ON a.id=r.active_alert_id AND a.connection_id=r.connection_id
      JOIN connections c ON c.id=r.connection_id
      JOIN moonshot_wallet_receipts w ON w.connection_id=c.id AND w.generation=c.generation
        AND w.billing_account_key=NEW.billing_account_key AND w.currency=NEW.currency
        AND w.observed_at=a.created_at AND w.observed_at<=NEW.observed_at
      WHERE r.connection_id=NEW.connection_id AND a.kind='low_balance'
    );

  UPDATE alerts SET resolved_at=MAX(created_at,NEW.observed_at)
  WHERE connection_id=NEW.connection_id AND kind='low_balance' AND resolved_at IS NULL
    AND id IN (SELECT d.alert_id FROM balance_rules r JOIN balance_alert_details d ON d.alert_id=r.active_alert_id
      WHERE r.connection_id=NEW.connection_id AND d.resource_id='account' AND d.metric_id='moonshot.admin_available_balance'
        AND d.payer_checkpoint_at IS NOT NEW.observed_at);

  UPDATE balance_rules SET active_alert_id=NULL WHERE connection_id=NEW.connection_id
    AND active_alert_id IN (SELECT d.alert_id FROM balance_alert_details d
      WHERE d.resource_id='account' AND d.metric_id='moonshot.admin_available_balance'
        AND d.payer_checkpoint_at IS NOT NEW.observed_at);
END;

-- Resolve the preceding epoch even when the new payer has no balance yet.
-- The existing resolution trigger cancels pending deliveries, including leased rows.
CREATE TRIGGER retire_moonshot_wallet_alert_epoch AFTER UPDATE OF billing_account_key,currency ON moonshot_forecast_payers
WHEN NEW.observed_at>OLD.observed_at AND (NEW.billing_account_key<>OLD.billing_account_key OR NEW.currency<>OLD.currency)
  AND EXISTS (SELECT 1 FROM connections WHERE id=NEW.connection_id AND provider_id='moonshot')
BEGIN
  UPDATE alerts SET resolved_at=MAX(created_at,NEW.observed_at)
  WHERE connection_id=NEW.connection_id AND kind='low_balance' AND resolved_at IS NULL
    AND id IN (SELECT d.alert_id FROM balance_rules r JOIN balance_alert_details d ON d.alert_id=r.active_alert_id
      WHERE r.connection_id=NEW.connection_id AND d.resource_id='account' AND d.metric_id='moonshot.admin_available_balance');

  UPDATE balance_rules SET active_alert_id=NULL WHERE connection_id=NEW.connection_id
    AND active_alert_id IN (SELECT d.alert_id FROM balance_alert_details d
      WHERE d.resource_id='account' AND d.metric_id='moonshot.admin_available_balance');
END;

-- A new alert is inserted after the collector writes the same-batch wallet receipt.
CREATE TRIGGER stamp_moonshot_wallet_alert_epoch AFTER INSERT ON balance_alert_details
WHEN NEW.resource_id='account' AND NEW.metric_id='moonshot.admin_available_balance'
BEGIN
  UPDATE balance_alert_details SET payer_checkpoint_at=(
    SELECT p.observed_at FROM alerts a
    JOIN connections c ON c.id=a.connection_id AND c.provider_id='moonshot'
    JOIN moonshot_forecast_payers p ON p.connection_id=c.id AND p.currency=NEW.currency
    JOIN moonshot_wallet_receipts w ON w.connection_id=c.id AND w.generation=c.generation
      AND w.billing_account_key=p.billing_account_key AND w.currency=p.currency
      AND w.observed_at=a.created_at AND w.observed_at>=p.observed_at
    WHERE a.id=NEW.alert_id AND a.kind='low_balance'
  ) WHERE alert_id=NEW.alert_id;
END;
