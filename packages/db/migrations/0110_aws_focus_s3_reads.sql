CREATE TABLE aws_focus_s3_reads (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  quote_hash TEXT NOT NULL UNIQUE,
  budget TEXT NOT NULL,
  scope_cipher TEXT,
  actor_id TEXT NOT NULL,
  session_hash TEXT,
  generation INTEGER NOT NULL,
  credential_fingerprint TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  running_until INTEGER,
  retry_not_before INTEGER NOT NULL DEFAULT 0,
  CHECK (scope_cipher IS NULL OR running_until IS NULL),
  CHECK ((scope_cipher IS NOT NULL OR running_until IS NOT NULL) = (session_hash IS NOT NULL))
);
