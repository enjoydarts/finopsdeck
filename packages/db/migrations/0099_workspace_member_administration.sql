-- Older Workers can continue inserting the original six invitation columns.
CREATE TABLE workspace_audit_events_new (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'invitation.created','invitation.revoked','invitation.redeemed',
    'member.role_changed','member.suspended','member.resumed'
  )),
  target_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome='success'),
  created_at INTEGER NOT NULL,
  target_name TEXT CHECK (length(target_name) BETWEEN 1 AND 80),
  before_role TEXT CHECK (before_role IN ('owner','admin','viewer')),
  after_role TEXT CHECK (after_role IN ('owner','admin','viewer')),
  before_status TEXT CHECK (before_status IN ('active','suspended')),
  after_status TEXT CHECK (after_status IN ('active','suspended')),
  CHECK (action LIKE 'invitation.%' OR
    (before_role IS NOT NULL AND after_role IS NOT NULL AND before_status IS NOT NULL AND after_status IS NOT NULL))
) WITHOUT ROWID;
-- A redeemed invitation can already have expired. Its redemption event records the enrolled member ID.
CREATE INDEX workspace_audit_upgrade_redemptions ON workspace_audit_events(target_id,actor_id)
  WHERE action='invitation.redeemed';
INSERT INTO workspace_audit_events_new(id,actor_id,action,target_id,outcome,created_at,target_name)
  SELECT e.id,e.actor_id,e.action,e.target_id,e.outcome,e.created_at,m.display_name
  FROM workspace_audit_events e
  LEFT JOIN workspace_invitations i ON i.id=e.target_id
  LEFT JOIN workspace_members m ON m.id=CASE
    WHEN e.action='invitation.redeemed' THEN e.actor_id
    WHEN i.member_id IS NOT NULL THEN i.member_id
    WHEN e.action='invitation.created' THEN (
      SELECT MIN(actor_id) FROM workspace_audit_events
      WHERE target_id=e.target_id AND action='invitation.redeemed' HAVING MIN(actor_id)=MAX(actor_id))
    END;
DROP TABLE workspace_audit_events;
ALTER TABLE workspace_audit_events_new RENAME TO workspace_audit_events;
-- The leading timestamp serves both the history page and bounded retention deletes.
CREATE INDEX workspace_audit_events_retention ON workspace_audit_events(created_at DESC,id DESC);
CREATE INDEX workspace_audit_events_redeemed ON workspace_audit_events(target_id,actor_id)
  WHERE action='invitation.redeemed';
CREATE INDEX workspace_members_active_owners ON workspace_members(id) WHERE role='owner' AND status='active';

CREATE TABLE workspace_member_reauth (
  session_hash TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  challenge TEXT NOT NULL,
  member_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('role','suspend','resume')),
  role TEXT CHECK (role IN ('owner','admin','viewer')),
  expected_role TEXT NOT NULL CHECK (expected_role IN ('owner','admin','viewer')),
  expected_status TEXT NOT NULL CHECK (expected_status IN ('active','suspended')),
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX workspace_member_reauth_expiry ON workspace_member_reauth(expires_at);
