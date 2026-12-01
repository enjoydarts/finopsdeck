-- A missing paid_at value does not establish an outstanding balance.
-- Preserve older derived readings outside the current dashboard and history.
CREATE TABLE turso_unverified_invoice_observations (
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
CREATE INDEX turso_unverified_invoice_connection ON turso_unverified_invoice_observations(connection_id);

INSERT INTO turso_unverified_invoice_observations
SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
FROM observations WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'turso')
  AND metric_id = 'turso.outstanding_invoice_amount' AND source = 'api'
UNION
SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
FROM metric_current WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'turso')
  AND metric_id = 'turso.outstanding_invoice_amount' AND source = 'api';

DELETE FROM observations WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'turso')
  AND metric_id = 'turso.outstanding_invoice_amount' AND source = 'api';

DELETE FROM metric_current WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'turso')
  AND metric_id = 'turso.outstanding_invoice_amount' AND source = 'api';
