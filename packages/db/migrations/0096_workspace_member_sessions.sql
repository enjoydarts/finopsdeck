CREATE TABLE workspace_member_sessions (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES workspace_members(id) ON DELETE CASCADE CHECK (member_id <> 'bootstrap-owner'),
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX workspace_member_sessions_expiry ON workspace_member_sessions(expires_at);
