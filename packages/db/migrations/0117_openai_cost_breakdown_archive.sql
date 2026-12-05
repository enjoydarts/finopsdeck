CREATE TABLE openai_cost_breakdown_archives (
  id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  grouping TEXT NOT NULL CHECK (grouping IN ('project_id','line_item','api_source','completion_window')),
  from_day TEXT NOT NULL,
  to_day TEXT NOT NULL,
  read_at TEXT NOT NULL,
  matched_count INTEGER NOT NULL CHECK (matched_count BETWEEN 1 AND 496),
  snapshot TEXT NOT NULL CHECK (length(CAST(snapshot AS BLOB)) <= 131072 AND json_valid(snapshot)),
  UNIQUE (connection_id,generation,grouping,read_at,from_day,to_day)
);

CREATE INDEX openai_cost_archive_retention ON openai_cost_breakdown_archives (connection_id,grouping,read_at);
