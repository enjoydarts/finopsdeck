-- Latest transfer observations and list-price estimate for one connection generation.
CREATE TABLE neon_organization_transfer_quotes (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  quote TEXT NOT NULL CHECK (json_valid(quote) AND length(quote) <= 524288)
) STRICT;
