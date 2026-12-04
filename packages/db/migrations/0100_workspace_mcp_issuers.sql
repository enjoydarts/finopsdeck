ALTER TABLE workspace_members ADD COLUMN mcp_grant_epoch INTEGER NOT NULL DEFAULT 0 CHECK (mcp_grant_epoch >= 0);

-- An already inactive initial owner must not regain pre-migration grants on restoration.
UPDATE workspace_members SET mcp_grant_epoch=1
  WHERE bootstrap_admin_id IS NOT NULL AND (role<>'owner' OR status<>'active');

-- Runs in the member update's transaction, including any audit and session changes.
CREATE TRIGGER workspace_member_revoke_mcp_grants AFTER UPDATE OF role,status ON workspace_members
WHEN OLD.role='owner' AND OLD.status='active' AND (NEW.role<>'owner' OR NEW.status<>'active')
BEGIN
  UPDATE workspace_members SET mcp_grant_epoch=OLD.mcp_grant_epoch+1 WHERE id=NEW.id;
END;

CREATE TABLE workspace_mcp_consents (
  session_hash TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  handle_hash TEXT NOT NULL,
  mcp_grant_epoch INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(session_hash,handle_hash)
) WITHOUT ROWID;
CREATE INDEX workspace_mcp_consents_expiry ON workspace_mcp_consents(expires_at);
