-- Observed byte-months repriced at the list rates checked on the date in the quote.
-- Only organization, project and day summaries are kept.
CREATE TABLE neon_organization_storage_quotes (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  quote TEXT NOT NULL CHECK (json_valid(quote) AND length(quote) <= 524288)
) STRICT;
