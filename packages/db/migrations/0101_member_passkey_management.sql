-- Existing invitation credentials have no user-supplied label.
ALTER TABLE workspace_member_passkeys ADD COLUMN label TEXT CHECK (length(label) BETWEEN 1 AND 80);

CREATE TABLE workspace_member_passkey_challenges (
  session_hash TEXT NOT NULL REFERENCES workspace_member_sessions(token_hash) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('authorize','register')),
  member_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add','remove')),
  challenge TEXT NOT NULL,
  label TEXT CHECK (length(label) BETWEEN 1 AND 80),
  credential_id TEXT,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (session_hash,purpose),
  CHECK ((purpose='authorize' AND action='add' AND credential_id IS NULL)
    OR (purpose='authorize' AND action='remove' AND credential_id IS NOT NULL AND label IS NULL)
    OR (purpose='register' AND action='add' AND credential_id IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX workspace_member_passkey_challenges_expiry ON workspace_member_passkey_challenges(expires_at);

-- A rolled-back Worker only understands the existing invitation and membership audit actions.
CREATE TABLE workspace_passkey_audit_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('passkey.added','passkey.removed')),
  target_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome='success'),
  created_at INTEGER NOT NULL,
  target_name TEXT CHECK (length(target_name) BETWEEN 1 AND 80)
) WITHOUT ROWID;
CREATE INDEX workspace_passkey_audit_events_retention ON workspace_passkey_audit_events(created_at DESC,id DESC);
