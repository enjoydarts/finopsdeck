ALTER TABLE neon_compute_quotes ADD COLUMN cycle_eligible INTEGER NOT NULL DEFAULT 0 CHECK (cycle_eligible IN (0,1));

CREATE TABLE neon_compute_cycle_issues (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  period_end TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  forecast TEXT NOT NULL CHECK (json_valid(forecast) AND length(forecast) <= 16384),
  outcome TEXT CHECK (json_valid(outcome) AND length(outcome) <= 4096),
  PRIMARY KEY (connection_id,generation,period_end)
) WITHOUT ROWID, STRICT;
