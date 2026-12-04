-- A former installation owner uses the personal passkey ceremony with a legacy session.
-- Either session store may own a challenge. Triggers below preserve logout cleanup.
CREATE TABLE workspace_member_passkey_challenges_next (
  session_hash TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('authorize','register')),
  member_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add','remove')),
  challenge TEXT NOT NULL,
  label TEXT CHECK (length(label) BETWEEN 1 AND 80),
  credential_id TEXT,
  expires_at INTEGER NOT NULL,
  authorizing_public_key TEXT,
  PRIMARY KEY (session_hash,purpose),
  CHECK ((purpose='authorize' AND action='add' AND credential_id IS NULL)
    OR (purpose='authorize' AND action='remove' AND credential_id IS NOT NULL AND label IS NULL)
    OR (purpose='register' AND action='add' AND credential_id IS NOT NULL))
) WITHOUT ROWID;
INSERT INTO workspace_member_passkey_challenges_next
  SELECT c.*,p.public_key FROM workspace_member_passkey_challenges c LEFT JOIN workspace_member_passkeys p
    ON c.purpose='register' AND p.member_id=c.member_id AND p.id=c.credential_id AND p.origin=c.origin;
DROP TABLE workspace_member_passkey_challenges;
ALTER TABLE workspace_member_passkey_challenges_next RENAME TO workspace_member_passkey_challenges;
CREATE INDEX workspace_member_passkey_challenges_expiry ON workspace_member_passkey_challenges(expires_at);
CREATE TRIGGER workspace_passkey_member_logout AFTER DELETE ON workspace_member_sessions BEGIN
  DELETE FROM workspace_member_passkey_challenges WHERE session_hash=OLD.token_hash AND member_id=OLD.member_id;
END;
CREATE TRIGGER workspace_passkey_bootstrap_logout AFTER DELETE ON sessions BEGIN
  DELETE FROM workspace_member_passkey_challenges WHERE session_hash=OLD.token_hash AND member_id='bootstrap-owner';
END;

-- A preceding Worker includes only the credential ID when it inserts or replaces a
-- registration challenge. Capture that credential's current public key in the same write.
CREATE TRIGGER workspace_passkey_snapshot_insert AFTER INSERT ON workspace_member_passkey_challenges
WHEN NEW.purpose='register' AND NEW.authorizing_public_key IS NULL AND NEW.member_id<>'bootstrap-owner' BEGIN
  UPDATE workspace_member_passkey_challenges SET authorizing_public_key=(
    SELECT public_key FROM workspace_member_passkeys WHERE id=NEW.credential_id AND member_id=NEW.member_id AND origin=NEW.origin
  ) WHERE session_hash=NEW.session_hash AND purpose=NEW.purpose;
END;
CREATE TRIGGER workspace_passkey_snapshot_replace AFTER UPDATE OF challenge,credential_id ON workspace_member_passkey_challenges
WHEN NEW.purpose='register' AND NEW.member_id<>'bootstrap-owner' AND NEW.authorizing_public_key IS OLD.authorizing_public_key BEGIN
  UPDATE workspace_member_passkey_challenges SET authorizing_public_key=(
    SELECT public_key FROM workspace_member_passkeys WHERE id=NEW.credential_id AND member_id=NEW.member_id AND origin=NEW.origin
  ) WHERE session_hash=NEW.session_hash AND purpose=NEW.purpose;
END;
