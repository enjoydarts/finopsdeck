ALTER TABLE workspace_members ADD COLUMN recovery_revision INTEGER NOT NULL DEFAULT 0 CHECK (recovery_revision >= 0);

-- A status or role round trip must not revive an earlier approval or code.
CREATE TRIGGER workspace_member_recovery_revision AFTER UPDATE OF status,role ON workspace_members
WHEN OLD.status<>NEW.status OR OLD.role<>NEW.role BEGIN
  UPDATE workspace_members SET recovery_revision=recovery_revision+1 WHERE id=NEW.id;
END;

CREATE TABLE workspace_passkey_recoveries (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL UNIQUE REFERENCES workspace_members(id) ON DELETE CASCADE CHECK (member_id<>'bootstrap-owner'),
  code_hash TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  target_revision INTEGER NOT NULL,
  target_role TEXT NOT NULL CHECK (target_role IN ('owner','admin','viewer')),
  issuer_id TEXT NOT NULL REFERENCES workspace_members(id) ON DELETE CASCADE CHECK (issuer_id<>member_id),
  issuer_epoch INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_passkey_recoveries_expiry ON workspace_passkey_recoveries(expires_at);

CREATE TABLE workspace_recovery_approvals (
  session_hash TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  issuer_epoch INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('issue','revoke')),
  target_id TEXT NOT NULL,
  target_revision INTEGER NOT NULL,
  target_role TEXT NOT NULL CHECK (target_role IN ('owner','admin','viewer')),
  recovery_id TEXT,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK ((action='issue' AND recovery_id IS NULL) OR (action='revoke' AND recovery_id IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX workspace_recovery_approvals_expiry ON workspace_recovery_approvals(expires_at);

CREATE TABLE workspace_recovery_challenges (
  recovery_id TEXT PRIMARY KEY REFERENCES workspace_passkey_recoveries(id) ON DELETE CASCADE,
  binding_hash TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_recovery_challenges_expiry ON workspace_recovery_challenges(expires_at);

-- Keep earlier Workers' closed sets of administrative and passkey action names usable.
CREATE TABLE workspace_recovery_audit_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('recovery.issued','recovery.revoked','recovery.completed')),
  target_id TEXT NOT NULL,
  target_name TEXT CHECK (length(target_name) BETWEEN 1 AND 80),
  outcome TEXT NOT NULL CHECK (outcome='success'),
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_recovery_audit_retention ON workspace_recovery_audit_events(created_at DESC,id DESC);
