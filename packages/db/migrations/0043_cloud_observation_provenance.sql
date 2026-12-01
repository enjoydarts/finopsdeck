-- Preserve earlier Hostinger quotes whose collection treated the scheduled
-- renewal event as the start of a charge period.
CREATE TABLE unverified_cloud_observations_0043 (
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
CREATE INDEX unverified_cloud_observations_0043_connection
  ON unverified_cloud_observations_0043(connection_id,metric_id,resource_id);

CREATE VIEW retired_cloud_observations_0043 AS
SELECT o.connection_id,o.resource_id,o.metric_id,o.kind,o.value,o.unit,o.currency,o.source,o.quality,o.coverage,o.completeness,o.observed_at,
  o.period_start,o.period_end,o.provider_updated_at,o.reset_at,o.reported_date
FROM (
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM observations
  UNION ALL
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM metric_current
) o JOIN connections c ON c.id = o.connection_id
WHERE o.source = 'api' AND c.provider_id = 'hostinger' AND o.metric_id = 'hostinger.scheduled_renewal_price';

INSERT INTO unverified_cloud_observations_0043 SELECT DISTINCT * FROM retired_cloud_observations_0043;
DROP VIEW retired_cloud_observations_0043;

DELETE FROM observations AS o WHERE o.source = 'api' AND EXISTS (
  SELECT 1 FROM unverified_cloud_observations_0043 a
  WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id AND a.resource_id = o.resource_id
);
DELETE FROM metric_current AS o WHERE o.source = 'api' AND EXISTS (
  SELECT 1 FROM unverified_cloud_observations_0043 a
  WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id AND a.resource_id = o.resource_id
);

-- The raw quota fields have always been in provider MB and GB. Restore the units
-- on readings collected before those units were declared.
UPDATE observations SET unit = CASE WHEN metric_id IN ('civo.memory_mb_used','civo.memory_mb_limit') THEN 'megabytes' ELSE 'gigabytes' END
WHERE source = 'api' AND unit = 'units' AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'civo')
  AND metric_id IN ('civo.memory_mb_used','civo.memory_mb_limit','civo.disk_gb_used','civo.disk_gb_limit');
UPDATE metric_current SET unit = CASE WHEN metric_id IN ('civo.memory_mb_used','civo.memory_mb_limit') THEN 'megabytes' ELSE 'gigabytes' END
WHERE source = 'api' AND unit = 'units' AND connection_id IN (SELECT id FROM connections WHERE provider_id = 'civo')
  AND metric_id IN ('civo.memory_mb_used','civo.memory_mb_limit','civo.disk_gb_used','civo.disk_gb_limit');
