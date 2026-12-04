ALTER TABLE workspace_members ADD COLUMN display_name TEXT CHECK (length(display_name) BETWEEN 1 AND 80);
CREATE INDEX workspace_members_enrolled ON workspace_members(status) WHERE status IN ('active','suspended');
CREATE INDEX workspace_member_sessions_member ON workspace_member_sessions(member_id);

CREATE TABLE workspace_invitations (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL UNIQUE REFERENCES workspace_members(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin','viewer')),
  code_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  operation_id TEXT UNIQUE
) WITHOUT ROWID;
CREATE INDEX workspace_invitations_expiry ON workspace_invitations(expires_at);
CREATE INDEX workspace_invitations_pending ON workspace_invitations(expires_at) WHERE operation_id IS NULL;

-- Cancelled or expired invitations release their reserved seat. Enrolled members survive cleanup.
CREATE TRIGGER workspace_invitation_release AFTER DELETE ON workspace_invitations BEGIN
  DELETE FROM workspace_members WHERE id=OLD.member_id AND status='pending';
END;

CREATE TABLE workspace_invite_challenges (
  invite_id TEXT PRIMARY KEY REFERENCES workspace_invitations(id) ON DELETE CASCADE,
  binding_hash TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_invite_challenges_expiry ON workspace_invite_challenges(expires_at);

CREATE TABLE workspace_member_passkeys (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES workspace_members(id) ON DELETE CASCADE CHECK (member_id <> 'bootstrap-owner'),
  origin TEXT NOT NULL,
  public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_member_passkeys_member ON workspace_member_passkeys(member_id);
CREATE INDEX workspace_member_passkeys_origin ON workspace_member_passkeys(origin);

-- The existing owner registration path treats an occupied credential ID as an unsuccessful insert.
CREATE TRIGGER passkeys_member_id_conflict BEFORE INSERT ON passkeys
WHEN EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=NEW.id) BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER workspace_member_passkeys_owner_id_conflict BEFORE INSERT ON workspace_member_passkeys
WHEN EXISTS (SELECT 1 FROM passkeys WHERE id=NEW.id) BEGIN
  SELECT RAISE(ABORT,'credential ID in use');
END;

-- Actor and target identifiers survive deletion of expired or cancelled pending members.
CREATE TABLE workspace_audit_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('invitation.created','invitation.revoked','invitation.redeemed')),
  target_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome='success'),
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_audit_events_retention ON workspace_audit_events(created_at);
