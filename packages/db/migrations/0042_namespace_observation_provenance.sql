-- Earlier CircleCI and GitLab.com snapshots used the generic account resource
-- without retaining the identity of the organization or namespace.
CREATE TABLE unscoped_provider_observations_0042 (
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
CREATE INDEX unscoped_provider_observations_0042_connection ON unscoped_provider_observations_0042(connection_id,metric_id);

CREATE VIEW legacy_namespace_connections_0042 AS
SELECT id,provider_id FROM connections WHERE provider_id IN ('circleci','gitlab');

INSERT INTO unscoped_provider_observations_0042
SELECT o.connection_id,o.resource_id,o.metric_id,o.kind,o.value,o.unit,o.currency,o.source,o.quality,o.coverage,o.completeness,o.observed_at,
  o.period_start,o.period_end,o.provider_updated_at,o.reset_at,o.reported_date
FROM observations o JOIN legacy_namespace_connections_0042 c ON c.id = o.connection_id
WHERE o.resource_id = 'account' AND o.source = 'api' AND substr(o.metric_id,1,length(c.provider_id)+1) = c.provider_id || '.'
UNION
SELECT o.connection_id,o.resource_id,o.metric_id,o.kind,o.value,o.unit,o.currency,o.source,o.quality,o.coverage,o.completeness,o.observed_at,
  o.period_start,o.period_end,o.provider_updated_at,o.reset_at,o.reported_date
FROM metric_current o JOIN legacy_namespace_connections_0042 c ON c.id = o.connection_id
WHERE o.resource_id = 'account' AND o.source = 'api' AND substr(o.metric_id,1,length(c.provider_id)+1) = c.provider_id || '.';

DROP VIEW legacy_namespace_connections_0042;

DELETE FROM observations AS o WHERE o.resource_id = 'account' AND o.source = 'api' AND EXISTS (
  SELECT 1 FROM unscoped_provider_observations_0042 a WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id
);
DELETE FROM metric_current AS o WHERE o.resource_id = 'account' AND o.source = 'api' AND EXISTS (
  SELECT 1 FROM unscoped_provider_observations_0042 a WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id
);
