-- The original identity can be recovered as an ordinary member after custody moves.
-- Copy both tables before dropping the old parent, whose foreign key cascades to challenges.
CREATE TABLE workspace_passkey_recoveries_next (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL UNIQUE REFERENCES workspace_members(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  target_revision INTEGER NOT NULL,
  target_role TEXT NOT NULL CHECK (target_role IN ('owner','admin','viewer')),
  issuer_id TEXT NOT NULL REFERENCES workspace_members(id) ON DELETE CASCADE CHECK (issuer_id<>member_id),
  issuer_epoch INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE workspace_recovery_challenges_next (
  recovery_id TEXT PRIMARY KEY REFERENCES workspace_passkey_recoveries_next(id) ON DELETE CASCADE,
  binding_hash TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO workspace_passkey_recoveries_next SELECT * FROM workspace_passkey_recoveries;
INSERT INTO workspace_recovery_challenges_next SELECT * FROM workspace_recovery_challenges;
DROP TABLE workspace_recovery_challenges;
DROP TABLE workspace_passkey_recoveries;
ALTER TABLE workspace_passkey_recoveries_next RENAME TO workspace_passkey_recoveries;
ALTER TABLE workspace_recovery_challenges_next RENAME TO workspace_recovery_challenges;
CREATE INDEX workspace_passkey_recoveries_expiry ON workspace_passkey_recoveries(expires_at);
CREATE INDEX workspace_recovery_challenges_expiry ON workspace_recovery_challenges(expires_at);

-- All compatible Workers start recovery writes by claiming this audit event. A member-based
-- recovery must never become an alternate means of taking the current installation account.
CREATE TRIGGER workspace_recovery_protect_installation_owner BEFORE INSERT ON workspace_recovery_audit_events
WHEN EXISTS (SELECT 1 FROM workspace_installation_authority WHERE id=1 AND owner_id=NEW.target_id) BEGIN
  SELECT RAISE(IGNORE);
END;
