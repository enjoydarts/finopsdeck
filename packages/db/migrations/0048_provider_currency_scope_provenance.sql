-- Preserve source rows before removing unsupported currency labels and legacy key scope.
CREATE TABLE unverified_provider_currency_scope_0048 (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL,
  source TEXT NOT NULL,
  quality TEXT NOT NULL,
  coverage TEXT NOT NULL,
  completeness TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  provider_updated_at TEXT,
  reset_at TEXT,
  reported_date TEXT
);
CREATE INDEX unverified_provider_currency_scope_0048_connection ON unverified_provider_currency_scope_0048(connection_id);

INSERT INTO unverified_provider_currency_scope_0048
SELECT DISTINCT m.*
FROM (
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
    observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date FROM observations
  UNION ALL
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
    observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date FROM metric_current
) m JOIN connections c ON c.id = m.connection_id
WHERE m.source='api' AND (
  (c.provider_id='namesilo' AND m.metric_id='namesilo.account_balance' AND m.currency<>'USD')
  OR (c.provider_id='aimlapi' AND m.resource_id='account'
    AND m.metric_id IN ('aimlapi.balance_credits','aimlapi.low_balance_threshold','aimlapi.low_balance'))
);

DELETE FROM observations WHERE source='api' AND (
  (connection_id IN (SELECT id FROM connections WHERE provider_id='namesilo')
    AND metric_id='namesilo.account_balance' AND currency<>'USD')
  OR (connection_id IN (SELECT id FROM connections WHERE provider_id='aimlapi') AND resource_id='account'
    AND metric_id IN ('aimlapi.balance_credits','aimlapi.low_balance_threshold','aimlapi.low_balance'))
);

DELETE FROM metric_current WHERE source='api' AND (
  (connection_id IN (SELECT id FROM connections WHERE provider_id='namesilo')
    AND metric_id='namesilo.account_balance' AND currency<>'USD')
  OR (connection_id IN (SELECT id FROM connections WHERE provider_id='aimlapi') AND resource_id='account'
    AND metric_id IN ('aimlapi.balance_credits','aimlapi.low_balance_threshold','aimlapi.low_balance'))
);

-- A rule referencing an unsupported denomination cannot evaluate or recover after recollection.
CREATE TABLE unverified_balance_rules_0048 (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  threshold TEXT NOT NULL,
  notify INTEGER NOT NULL,
  active_alert_id TEXT
);
INSERT INTO unverified_balance_rules_0048
SELECT r.connection_id,r.revision,r.resource_id,r.metric_id,r.currency,r.threshold,r.notify,r.active_alert_id
FROM balance_rules r JOIN connections c ON c.id=r.connection_id
WHERE c.provider_id='namesilo' AND r.metric_id='namesilo.account_balance' AND r.currency<>'USD';
DELETE FROM balance_rules WHERE connection_id IN (SELECT connection_id FROM unverified_balance_rules_0048);
