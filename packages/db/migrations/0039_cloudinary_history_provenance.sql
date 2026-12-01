-- Older Admin history used a query parameter where the API expects a path
-- segment. Preserve the original records outside the displayed history because
-- the returned snapshot cannot establish usage for the requested day. Old
-- current readings used last_updated as their report date. Keep their values
-- at the actual observation time and retain the original label here.
CREATE TABLE cloudinary_unverified_history (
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
CREATE INDEX cloudinary_unverified_history_connection ON cloudinary_unverified_history(connection_id);

INSERT INTO cloudinary_unverified_history (
  connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
)
SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
FROM observations WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'cloudinary')
  AND source = 'api' AND resource_id GLOB 'environment/*'
  AND (reported_date IS NOT NULL OR (period_start IS NOT NULL AND period_end IS NOT NULL))
UNION
SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
FROM metric_current WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'cloudinary')
  AND source = 'api' AND resource_id GLOB 'environment/*'
  AND (reported_date IS NOT NULL OR (period_start IS NOT NULL AND period_end IS NOT NULL));

DELETE FROM observations WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'cloudinary')
  AND source = 'api' AND resource_id GLOB 'environment/*' AND period_start IS NOT NULL AND period_end IS NOT NULL;

DELETE FROM metric_current WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'cloudinary')
  AND source = 'api' AND resource_id GLOB 'environment/*' AND period_start IS NOT NULL AND period_end IS NOT NULL;

UPDATE OR IGNORE observations SET reported_date = NULL
WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'cloudinary')
  AND source = 'api' AND resource_id GLOB 'environment/*' AND reported_date IS NOT NULL
  AND period_start IS NULL AND period_end IS NULL;
-- A collision already has an undated reading at the same collection instant.
-- The conflicting legacy label and value were copied above.
DELETE FROM observations WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'cloudinary')
  AND source = 'api' AND resource_id GLOB 'environment/*' AND reported_date IS NOT NULL
  AND period_start IS NULL AND period_end IS NULL;

UPDATE metric_current SET reported_date = NULL
WHERE connection_id IN (SELECT id FROM connections WHERE provider_id = 'cloudinary')
  AND source = 'api' AND resource_id GLOB 'environment/*' AND reported_date IS NOT NULL
  AND period_start IS NULL AND period_end IS NULL;
