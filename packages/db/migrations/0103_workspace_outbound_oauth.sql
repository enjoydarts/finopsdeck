-- Preserve the original table shape for a Worker already serving a bootstrap callback.
CREATE TABLE outbound_oauth_attempts_next (
  state_hash TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  expected_generation INTEGER,
  label TEXT NOT NULL,
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  encrypted TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  owner_id TEXT NOT NULL DEFAULT 'bootstrap-owner',
  owner_epoch INTEGER NOT NULL DEFAULT 0,
  UNIQUE(session_hash, connection_id)
);
INSERT INTO outbound_oauth_attempts_next
  (state_hash,session_hash,connection_id,expected_generation,label,issuer,redirect_uri,encrypted,expires_at)
  SELECT state_hash,session_hash,connection_id,expected_generation,label,issuer,redirect_uri,encrypted,expires_at
  FROM outbound_oauth_attempts;
DROP TABLE outbound_oauth_attempts;
ALTER TABLE outbound_oauth_attempts_next RENAME TO outbound_oauth_attempts;
CREATE INDEX outbound_oauth_expiry ON outbound_oauth_attempts(expires_at);

CREATE VIEW outbound_oauth_owner_sessions AS
  SELECT s.token_hash, m.id AS owner_id, m.mcp_grant_epoch AS owner_epoch, s.expires_at, a.canonical_origin AS origin
  FROM sessions s JOIN workspace_members m ON m.bootstrap_admin_id=s.admin_id JOIN admin a ON a.id=s.admin_id
  WHERE m.role='owner' AND m.status='active'
  UNION ALL
  SELECT s.token_hash, m.id, m.mcp_grant_epoch, s.expires_at, a.canonical_origin
  FROM workspace_member_sessions s JOIN workspace_members m ON m.id=s.member_id CROSS JOIN admin a
  WHERE m.role='owner' AND m.status='active' AND a.id=1;

-- Match the old cascading deletion for both kinds of session.
CREATE TRIGGER outbound_oauth_bootstrap_logout AFTER DELETE ON sessions BEGIN
  DELETE FROM outbound_oauth_attempts WHERE session_hash=OLD.token_hash AND owner_id='bootstrap-owner';
END;
CREATE TRIGGER outbound_oauth_member_logout AFTER DELETE ON workspace_member_sessions BEGIN
  DELETE FROM outbound_oauth_attempts WHERE session_hash=OLD.token_hash AND owner_id=OLD.member_id;
END;
