-- The organization-wide visibility proof applies only to the inventory scan that supplied it.
ALTER TABLE neon_free_compute_plans ADD COLUMN storage_org_scan_at TEXT;

CREATE TABLE neon_free_storage_projects (
  connection_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  scan_started_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  used_bytes TEXT,
  branches TEXT,
  samples TEXT NOT NULL CHECK (json_type(samples)='array' AND json_array_length(samples)<=8),
  PRIMARY KEY (connection_id,resource_id),
  FOREIGN KEY (connection_id,resource_id) REFERENCES collection_resources(connection_id,resource_id) ON DELETE CASCADE,
  CHECK ((used_bytes IS NULL AND branches IS NULL AND json_array_length(samples)=0)
      OR (used_bytes IS NOT NULL AND branches IS NOT NULL AND json_type(branches)='array'
        AND json_array_length(branches) BETWEEN 1 AND 100 AND json_array_length(samples)>0))
) STRICT;

CREATE TRIGGER reset_neon_free_storage_plan AFTER UPDATE ON neon_free_compute_plans
WHEN NEW.generation<>OLD.generation OR (OLD.plan='free' AND NEW.plan<>'free')
BEGIN
  DELETE FROM neon_free_storage_projects WHERE connection_id=NEW.connection_id;
  UPDATE neon_free_compute_plans SET storage_org_scan_at=NULL WHERE connection_id=NEW.connection_id;
END;
