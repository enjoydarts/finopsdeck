CREATE TABLE business_unit_counts (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  project_id TEXT,
  project_label TEXT,
  from_day TEXT NOT NULL,
  to_day TEXT NOT NULL CHECK (to_day >= from_day),
  unit TEXT NOT NULL CHECK (unit IN ('articles','users','requests','items')),
  quantity TEXT NOT NULL CHECK (length(quantity) BETWEEN 1 AND 30 AND quantity NOT GLOB '*[^0-9]*'),
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((project_id IS NULL) = (project_label IS NULL))
) WITHOUT ROWID;

CREATE UNIQUE INDEX business_unit_count_scope ON business_unit_counts(
  connection_id,COALESCE(project_id,''),from_day,to_day,unit
);
CREATE INDEX business_unit_count_order ON business_unit_counts(updated_at DESC,id);
