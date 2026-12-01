-- Preserve older email observations with uncertain bucket, identity or unit provenance.
CREATE TABLE unverified_email_observations_0044 (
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
CREATE INDEX unverified_email_observations_0044_connection
  ON unverified_email_observations_0044(connection_id,metric_id,resource_id);

CREATE VIEW retired_email_observations_0044 AS
SELECT o.connection_id,o.resource_id,o.metric_id,o.kind,o.value,o.unit,o.currency,o.source,o.quality,o.coverage,o.completeness,o.observed_at,
  o.period_start,o.period_end,o.provider_updated_at,o.reset_at,o.reported_date
FROM (
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM observations
  UNION ALL
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM metric_current
) o JOIN connections c ON c.id = o.connection_id
WHERE o.source = 'api' AND (
  (c.provider_id = 'mailgun' AND o.metric_id IN (
    'mailgun.daily_billable_processed','mailgun.daily_product_usage','mailgun.daily_event_count'))
  OR (c.provider_id = 'mailjet' AND
    (substr(o.metric_id,1,17) = 'mailjet.lifetime_' OR o.metric_id = 'mailjet.daily_event_count'))
  OR (c.provider_id = 'mailersend' AND
    (o.metric_id IN ('mailersend.requests_per_minute_limit','mailersend.retention_days')
      OR (o.metric_id = 'mailersend.purchased_addon' AND o.resource_id = 'addon/data_retention_days')))
);

INSERT INTO unverified_email_observations_0044 SELECT DISTINCT * FROM retired_email_observations_0044;
DROP VIEW retired_email_observations_0044;

DELETE FROM observations AS o WHERE o.source = 'api' AND EXISTS (
  SELECT 1 FROM unverified_email_observations_0044 a
  WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id AND a.resource_id = o.resource_id
);
DELETE FROM metric_current AS o WHERE o.source = 'api' AND EXISTS (
  SELECT 1 FROM unverified_email_observations_0044 a
  WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id AND a.resource_id = o.resource_id
);

-- These readings came directly from the US host and retain their original amounts.
UPDATE observations SET resource_id = 'region/us', coverage = 'resource'
WHERE source = 'api' AND resource_id = 'account' AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'mailgun')
  AND metric_id IN ('mailgun.monthly_messages_sent','mailgun.monthly_custom_limit');
UPDATE metric_current SET resource_id = 'region/us', coverage = 'resource'
WHERE source = 'api' AND resource_id = 'account' AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'mailgun')
  AND metric_id IN ('mailgun.monthly_messages_sent','mailgun.monthly_custom_limit');
