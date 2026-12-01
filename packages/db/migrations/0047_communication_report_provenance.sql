-- Archive exact legacy source rows before repairing dates and retiring unsupported provenance.
CREATE TABLE unverified_communication_reports_0047 (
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
CREATE INDEX unverified_communication_reports_0047_connection ON unverified_communication_reports_0047(connection_id);

INSERT INTO unverified_communication_reports_0047
SELECT DISTINCT m.*
FROM (
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
    observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date FROM observations
  UNION ALL
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
    observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date FROM metric_current
) m JOIN connections c ON c.id = m.connection_id
WHERE m.source='api' AND (
  (c.provider_id='mailtrap' AND m.metric_id GLOB 'mailtrap.daily_*'
    AND m.metric_id NOT GLOB 'mailtrap.daily_sending_*' AND m.metric_id NOT GLOB 'mailtrap.daily_marketing_*')
  OR (c.provider_id='sendgrid' AND (
    m.metric_id='sendgrid.daily_dropped' OR (m.metric_id='sendgrid.emails_used' AND m.kind='period_total')
    OR (m.metric_id GLOB 'sendgrid.daily_*' AND (m.period_start IS NOT NULL OR m.period_end IS NOT NULL))
  ))
);

-- The legacy SendGrid parser validated the returned date against the requested date.
-- That calendar date remains valid even though the old UTC boundaries do not.
UPDATE OR IGNORE observations
SET reported_date=COALESCE(reported_date,substr(period_start,1,10)), period_start=NULL, period_end=NULL
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='sendgrid')
  AND metric_id GLOB 'sendgrid.daily_*' AND metric_id<>'sendgrid.daily_dropped'
  AND (period_start IS NOT NULL OR period_end IS NOT NULL)
  AND (reported_date IS NOT NULL OR period_start IS NOT NULL);
UPDATE observations SET kind='gauge'
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='sendgrid')
  AND metric_id='sendgrid.emails_used' AND kind='period_total';

UPDATE metric_current
SET reported_date=COALESCE(reported_date,substr(period_start,1,10)), period_start=NULL, period_end=NULL
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='sendgrid')
  AND metric_id GLOB 'sendgrid.daily_*' AND metric_id<>'sendgrid.daily_dropped'
  AND (period_start IS NOT NULL OR period_end IS NOT NULL)
  AND (reported_date IS NOT NULL OR period_start IS NOT NULL);
UPDATE metric_current SET kind='gauge'
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='sendgrid')
  AND metric_id='sendgrid.emails_used' AND kind='period_total';

DELETE FROM observations
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='sendgrid')
  AND (metric_id='sendgrid.daily_dropped' OR
    (metric_id GLOB 'sendgrid.daily_*' AND (period_start IS NOT NULL OR period_end IS NOT NULL)));
DELETE FROM observations
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='mailtrap')
  AND metric_id GLOB 'mailtrap.daily_*'
  AND metric_id NOT GLOB 'mailtrap.daily_sending_*' AND metric_id NOT GLOB 'mailtrap.daily_marketing_*';

DELETE FROM metric_current
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='sendgrid')
  AND (metric_id='sendgrid.daily_dropped' OR
    (metric_id GLOB 'sendgrid.daily_*' AND (period_start IS NOT NULL OR period_end IS NOT NULL)));
DELETE FROM metric_current
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='mailtrap')
  AND metric_id GLOB 'mailtrap.daily_*'
  AND metric_id NOT GLOB 'mailtrap.daily_sending_*' AND metric_id NOT GLOB 'mailtrap.daily_marketing_*';
