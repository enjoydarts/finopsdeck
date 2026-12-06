CREATE TABLE neon_free_compute_plans (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  scan_started_at TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (plan IN ('free','other','unconfirmed'))
) STRICT;

CREATE TABLE neon_free_compute_projects (
  connection_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  scan_started_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  subscription TEXT CHECK (subscription IN ('free_v2','free_v3')),
  period_start TEXT,
  period_end TEXT,
  used_cu_seconds TEXT,
  configured_limit_cu_seconds TEXT,
  samples TEXT NOT NULL CHECK (json_type(samples)='array' AND json_array_length(samples)<=8),
  PRIMARY KEY (connection_id,resource_id),
  FOREIGN KEY (connection_id,resource_id) REFERENCES collection_resources(connection_id,resource_id) ON DELETE CASCADE,
  CHECK ((subscription IS NULL AND period_start IS NULL AND period_end IS NULL AND used_cu_seconds IS NULL
      AND configured_limit_cu_seconds IS NULL AND json_array_length(samples)=0)
    OR (subscription IS NOT NULL AND period_start IS NOT NULL AND period_end IS NOT NULL
      AND used_cu_seconds IS NOT NULL AND json_array_length(samples)>0))
) STRICT;

-- Losing organization plan evidence breaks the continuity of every project sample.
CREATE TRIGGER reset_neon_free_compute_plan AFTER UPDATE ON neon_free_compute_plans
WHEN NEW.generation <> OLD.generation OR (OLD.plan='free' AND NEW.plan<>'free')
BEGIN
  DELETE FROM neon_free_compute_projects WHERE connection_id=NEW.connection_id;
END;

CREATE INDEX neon_project_inventory_by_scan ON collection_resources(connection_id,seen_at)
WHERE resource_id GLOB 'project/*';
