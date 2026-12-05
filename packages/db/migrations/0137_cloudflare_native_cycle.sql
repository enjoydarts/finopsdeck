-- Keep the current explicitly checked term once per connection. No provider identifiers or secrets are retained.
CREATE TABLE cloudflare_native_cycle (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  checked_at TEXT NOT NULL,
  payer_key TEXT NOT NULL CHECK (length(payer_key)=64 AND payer_key NOT GLOB '*[^a-f0-9]*'),
  evidence TEXT NOT NULL CHECK (length(CAST(evidence AS BLOB))<=16384 AND json_valid(evidence))
) WITHOUT ROWID;
