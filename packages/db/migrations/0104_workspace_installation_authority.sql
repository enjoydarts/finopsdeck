-- The original member, WebAuthn user handle and provider configuration keep their identities.
CREATE TABLE workspace_installation_authority (
  id INTEGER PRIMARY KEY CHECK (id=1),
  owner_id TEXT NOT NULL REFERENCES workspace_members(id),
  access_hash TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation>=0)
);
INSERT INTO workspace_installation_authority(id,owner_id,access_hash)
  SELECT a.id,m.id,a.access_hash FROM admin a JOIN workspace_members m ON m.bootstrap_admin_id=a.id;

-- The previous Worker's setup inserts the admin, which creates this member in the same statement.
CREATE TRIGGER workspace_installation_authority_setup AFTER INSERT ON workspace_members
WHEN NEW.bootstrap_admin_id IS NOT NULL BEGIN
  INSERT INTO workspace_installation_authority(id,owner_id,access_hash)
    SELECT id,NEW.id,access_hash FROM admin WHERE id=NEW.bootstrap_admin_id;
END;
CREATE TRIGGER workspace_installation_keep_owner BEFORE UPDATE OF role,status ON workspace_members
WHEN (NEW.role<>'owner' OR NEW.status<>'active') AND EXISTS (
  SELECT 1 FROM workspace_installation_authority WHERE owner_id=OLD.id
) BEGIN
  SELECT RAISE(ABORT,'current installation owner must remain active');
END;

CREATE VIEW workspace_installation_owner_keys AS
  SELECT m.id AS owner_id,p.id AS credential_id,p.public_key,p.origin FROM passkeys p
    JOIN workspace_members m ON m.bootstrap_admin_id=p.admin_id WHERE m.role='owner' AND m.status='active'
  UNION ALL
  SELECT m.id,p.id,p.public_key,p.origin FROM workspace_member_passkeys p
    JOIN workspace_members m ON m.id=p.member_id WHERE m.role='owner' AND m.status='active';

-- One proposal can be live for the installation. Both parties and the proposer's verified
-- public credential are rechecked at acceptance, including after role or recovery round trips.
CREATE TABLE workspace_installation_transfers (
  slot INTEGER PRIMARY KEY CHECK (slot=1),
  id TEXT NOT NULL UNIQUE,
  from_id TEXT NOT NULL,
  target_id TEXT NOT NULL CHECK (target_id<>from_id),
  origin TEXT NOT NULL,
  generation INTEGER NOT NULL,
  from_epoch INTEGER NOT NULL,
  target_epoch INTEGER NOT NULL,
  from_revision INTEGER NOT NULL,
  target_revision INTEGER NOT NULL,
  proposer_credential_id TEXT NOT NULL,
  proposer_public_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE VIEW workspace_live_installation_transfers AS
  SELECT t.* FROM workspace_installation_transfers t
  JOIN workspace_installation_authority a ON a.id=1 AND a.owner_id=t.from_id AND a.generation=t.generation
  JOIN admin site ON site.id=1 AND site.canonical_origin=t.origin
  JOIN workspace_members f ON f.id=t.from_id AND f.mcp_grant_epoch=t.from_epoch AND f.recovery_revision=t.from_revision
  JOIN workspace_members r ON r.id=t.target_id AND r.mcp_grant_epoch=t.target_epoch AND r.recovery_revision=t.target_revision
  WHERE t.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)
    AND EXISTS (SELECT 1 FROM workspace_installation_owner_keys k WHERE k.owner_id=f.id AND k.origin=t.origin
      AND k.credential_id=t.proposer_credential_id AND k.public_key=t.proposer_public_key)
    AND EXISTS (SELECT 1 FROM workspace_installation_owner_keys k WHERE k.owner_id=r.id AND k.origin=t.origin);

CREATE TABLE workspace_installation_challenges (
  session_hash TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('propose','cancel','accept')),
  transfer_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  from_epoch INTEGER NOT NULL,
  target_epoch INTEGER NOT NULL,
  from_revision INTEGER NOT NULL,
  target_revision INTEGER NOT NULL,
  challenge TEXT NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0,1)),
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_installation_challenges_expiry ON workspace_installation_challenges(expires_at);
-- A new nomination ceremony supersedes the custodian's earlier one, including on another
-- device. Canceling the eventual proposal cannot make a competing nomination usable again.
CREATE UNIQUE INDEX workspace_installation_one_nomination ON workspace_installation_challenges(action) WHERE action='propose';

CREATE TABLE workspace_installation_audit_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('ownership.proposed','ownership.canceled','ownership.transferred')),
  target_id TEXT NOT NULL,
  target_name TEXT CHECK (length(target_name) BETWEEN 1 AND 80),
  outcome TEXT NOT NULL CHECK (outcome='success'),
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_installation_audit_retention ON workspace_installation_audit_events(created_at DESC,id DESC);
