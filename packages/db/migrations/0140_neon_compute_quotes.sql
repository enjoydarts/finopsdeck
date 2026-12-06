CREATE TABLE neon_compute_quotes (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  quote TEXT NOT NULL CHECK (json_valid(quote) AND length(quote) <= 131072)
) STRICT;
