-- Paid quotes and forecasts issued after the credential's organization scope has been verified.
-- Separate tables keep pre-verification receipts intact, including across Worker rollbacks.
CREATE TABLE neon_organization_compute_quotes (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  quote TEXT NOT NULL CHECK (json_valid(quote) AND length(quote) <= 131072),
  cycle_eligible INTEGER NOT NULL DEFAULT 0 CHECK (cycle_eligible IN (0,1))
) STRICT;

CREATE TABLE neon_organization_compute_cycle_issues (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  period_end TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  forecast TEXT NOT NULL CHECK (json_valid(forecast) AND length(forecast) <= 16384),
  outcome TEXT CHECK (json_valid(outcome) AND length(outcome) <= 4096),
  PRIMARY KEY (connection_id,generation,period_end)
) WITHOUT ROWID, STRICT;
