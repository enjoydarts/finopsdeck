-- Earlier Bitly metrics omitted the organization identity, and Bannerbear
-- snapshots assigned the collection month's UTC boundaries without source evidence.
CREATE TABLE unverified_workspace_observations_0049 (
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
CREATE INDEX unverified_workspace_observations_0049_connection
  ON unverified_workspace_observations_0049(connection_id,metric_id,resource_id,observed_at);

CREATE VIEW retired_workspace_observations_0049 AS
SELECT o.connection_id,o.resource_id,o.metric_id,o.kind,o.value,o.unit,o.currency,o.source,o.quality,o.coverage,o.completeness,o.observed_at,
  o.period_start,o.period_end,o.provider_updated_at,o.reset_at,o.reported_date
FROM (
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM observations
  UNION ALL
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM metric_current
) o JOIN connections c ON c.id=o.connection_id
WHERE o.source='api' AND (
  (c.provider_id='bitly' AND (
    (o.metric_id='bitly.daily_links' AND o.resource_id='account') OR
    (o.metric_id IN ('bitly.plan_count','bitly.plan_limit') AND o.resource_id GLOB 'plan/*')))
  OR (c.provider_id='bannerbear' AND o.resource_id='account'
    AND o.metric_id IN ('bannerbear.used_credits','bannerbear.credit_limit')
    AND (o.period_start IS NOT NULL OR o.period_end IS NOT NULL OR o.reset_at IS NOT NULL))
);

INSERT INTO unverified_workspace_observations_0049 SELECT DISTINCT * FROM retired_workspace_observations_0049;
DROP VIEW retired_workspace_observations_0049;

DELETE FROM observations AS o WHERE o.source='api' AND EXISTS (
  SELECT 1 FROM unverified_workspace_observations_0049 a
  WHERE a.connection_id=o.connection_id AND a.resource_id=o.resource_id AND a.metric_id=o.metric_id
    AND a.observed_at=o.observed_at AND a.currency=o.currency
    AND a.period_start IS o.period_start AND a.period_end IS o.period_end AND a.reset_at IS o.reset_at
);
DELETE FROM metric_current AS o WHERE o.source='api' AND EXISTS (
  SELECT 1 FROM unverified_workspace_observations_0049 a
  WHERE a.connection_id=o.connection_id AND a.resource_id=o.resource_id AND a.metric_id=o.metric_id
    AND a.observed_at=o.observed_at AND a.currency=o.currency
    AND a.period_start IS o.period_start AND a.period_end IS o.period_end AND a.reset_at IS o.reset_at
);
