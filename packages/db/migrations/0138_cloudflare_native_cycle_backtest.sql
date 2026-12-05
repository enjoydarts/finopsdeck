-- One issued forecast per native term, and a separate versioned receipt for a fractional closing day.
CREATE TABLE cloudflare_native_cycle_issues (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  period_end TEXT NOT NULL,
  period_start TEXT NOT NULL CHECK (period_start < period_end),
  issued_at TEXT NOT NULL CHECK (issued_at >= period_start AND issued_at < period_end),
  payer_key TEXT NOT NULL CHECK (length(payer_key)=64 AND payer_key NOT GLOB '*[^a-f0-9]*'),
  subscription_scope TEXT NOT NULL CHECK (length(subscription_scope)=64 AND subscription_scope NOT GLOB '*[^a-f0-9]*'),
  forecasts TEXT NOT NULL CHECK (length(CAST(forecasts AS BLOB))<=16384 AND json_valid(forecasts)),
  opening_at TEXT,
  opening_amounts TEXT CHECK (opening_amounts IS NULL OR (length(CAST(opening_amounts AS BLOB))<=16384 AND json_valid(opening_amounts))),
  closing_at TEXT,
  closing_amounts TEXT CHECK (closing_amounts IS NULL OR (length(CAST(closing_amounts AS BLOB))<=16384 AND json_valid(closing_amounts))),
  PRIMARY KEY (connection_id,generation,period_end)
) WITHOUT ROWID;
