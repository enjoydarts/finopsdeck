-- Public client registration is reused for the instance's exact callback URI.
CREATE TABLE outbound_oauth_clients (
  redirect_uri TEXT PRIMARY KEY,
  encrypted TEXT,
  owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL
);
CREATE TABLE outbound_oauth_attempts (
  state_hash TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  expected_generation INTEGER,
  label TEXT NOT NULL,
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  encrypted TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE(session_hash, connection_id)
);
CREATE INDEX outbound_oauth_expiry ON outbound_oauth_attempts(expires_at);
CREATE TABLE outbound_oauth_grants (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  refresh_owner TEXT,
  refresh_until INTEGER,
  reauthorize INTEGER NOT NULL DEFAULT 0
);
