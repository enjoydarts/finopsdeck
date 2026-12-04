import { isToken } from '../../../../../packages/core/src/security.ts';
import { bootstrapMemberId } from './auth.ts';
import type { WorkspaceRole } from './workspace-permissions.ts';

type EnrolledStatus = 'active' | 'suspended';
export interface MemberChange {
  memberId: string;
  action: 'role' | 'suspend' | 'resume';
  role: WorkspaceRole | null;
  expectedRole: WorkspaceRole;
  expectedStatus: EnrolledStatus;
}

export interface WorkspaceAuditEvent {
  id: string;
  actorId: string;
  actorName: string | null;
  action: 'invitation.created' | 'invitation.revoked' | 'invitation.redeemed'
    | 'member.role_changed' | 'member.suspended' | 'member.resumed' | 'passkey.added' | 'passkey.removed'
    | 'recovery.issued' | 'recovery.revoked' | 'recovery.completed'
    | 'ownership.proposed' | 'ownership.canceled' | 'ownership.transferred';
  targetId: string | null;
  targetName: string | null;
  outcome: 'success';
  createdAt: number;
  beforeRole: WorkspaceRole | null;
  afterRole: WorkspaceRole | null;
  beforeStatus: EnrolledStatus | null;
  afterStatus: EnrolledStatus | null;
}

const now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const retentionMs = 90 * 86_400_000;
const pageSize = 25;

function isRole(value: unknown): value is WorkspaceRole {
  return value === 'owner' || value === 'admin' || value === 'viewer';
}

export function parseWorkspaceMemberChange(input: { [K in keyof MemberChange]?: unknown }): MemberChange | null {
  const { memberId, action, role, expectedRole, expectedStatus } = input;
  if ((memberId!==bootstrapMemberId && !isToken(memberId)) || !isRole(expectedRole) ||
      (expectedStatus !== 'active' && expectedStatus !== 'suspended')) return null;
  if (action === 'role' && expectedStatus === 'active' && isRole(role) && role !== expectedRole)
    return { memberId, action, role, expectedRole, expectedStatus };
  if (role != null) return null;
  if ((action === 'suspend' && expectedStatus === 'active') || (action === 'resume' && expectedStatus === 'suspended'))
    return { memberId, action, role: null, expectedRole, expectedStatus };
  return null;
}

export async function applyWorkspaceMemberChange(
  db: D1Database, actorId: string, sessionHash: string, change: MemberChange
): Promise<boolean> {
  if (!parseWorkspaceMemberChange(change)) return false;
  const operationId = crypto.randomUUID();
  const action = { role: 'member.role_changed', suspend: 'member.suspended', resume: 'member.resumed' }[change.action];
  const afterRole = change.role ?? change.expectedRole;
  const afterStatus = change.action === 'suspend' ? 'suspended' : 'active';

  // The new audit row authorizes only the following writes in this D1 transaction.
  const statements = [
    db.prepare(`INSERT INTO workspace_audit_events
      (id,actor_id,action,target_id,target_name,outcome,created_at,before_role,after_role,before_status,after_status)
      SELECT ?1,actor.id,?2,target.id,target.display_name,'success',${now},target.role,?3,target.status,?4
      FROM workspace_members actor JOIN workspace_members target ON target.id=?5
      WHERE actor.id=?6 AND actor.role='owner' AND actor.status='active'
      AND (EXISTS (SELECT 1 FROM sessions WHERE token_hash=?7 AND admin_id=actor.bootstrap_admin_id AND expires_at>${now})
        OR EXISTS (SELECT 1 FROM workspace_member_sessions WHERE token_hash=?7 AND member_id=actor.id AND expires_at>${now}))
      AND EXISTS (SELECT 1 FROM workspace_installation_authority WHERE id=1 AND owner_id<>target.id)
      AND target.role=?8 AND target.status=?9
      AND (target.role<>'owner' OR target.status<>'active' OR EXISTS (
        SELECT 1 FROM workspace_members WHERE role='owner' AND status='active' AND id<>target.id))`)
      .bind(operationId, action, afterRole, afterStatus, change.memberId, actorId, sessionHash, change.expectedRole, change.expectedStatus),
    db.prepare(`UPDATE workspace_members SET role=?2,status=?3
      WHERE id=(SELECT target_id FROM workspace_audit_events WHERE id=?1)`).bind(operationId, afterRole, afterStatus)
  ];
  if (change.action === 'suspend') {
    statements.push(change.memberId===bootstrapMemberId
      ? db.prepare(`DELETE FROM sessions WHERE admin_id=1 AND EXISTS(SELECT 1 FROM workspace_audit_events WHERE id=?)`).bind(operationId)
      : db.prepare(`DELETE FROM workspace_member_sessions
        WHERE member_id=(SELECT target_id FROM workspace_audit_events WHERE id=?)`).bind(operationId));
  }
  const [claimed] = await db.batch(statements);
  return claimed.meta.changes === 1;
}

export async function listWorkspaceAudit(db: D1Database, actorId: string, cursor: unknown) {
  // Cursor fields are generated from an epoch millisecond and the UUID of the last visible event.
  const match = typeof cursor === 'string' && cursor.length <= 64
    ? /^(\d{1,15})\.([a-zA-Z0-9_-]{1,48})$/.exec(cursor) : null;
  if (cursor != null && !match) return { events: [] as WorkspaceAuditEvent[], nextCursor: null };
  const boundary = match ? 'AND (created_at,id)<(?3,?4)' : '';
  const window = `WHERE created_at>${now}-?2 ${boundary} ORDER BY created_at DESC,id DESC LIMIT ${pageSize + 1}`;
  // Bound each indexed scan before merging the sources and looking up display names.
  const statement = db.prepare(`WITH
    membership AS (SELECT id,actor_id,action,target_id,outcome,created_at,target_name,
      before_role,after_role,before_status,after_status FROM workspace_audit_events ${window}),
    passkeys AS (SELECT id,actor_id,action,target_id,outcome,created_at,target_name,
      NULL AS before_role,NULL AS after_role,NULL AS before_status,NULL AS after_status FROM workspace_passkey_audit_events ${window}),
    recoveries AS (SELECT id,actor_id,action,target_id,outcome,created_at,target_name,
      NULL AS before_role,NULL AS after_role,NULL AS before_status,NULL AS after_status FROM workspace_recovery_audit_events ${window}),
    ownership AS (SELECT id,actor_id,action,target_id,outcome,created_at,target_name,
      NULL AS before_role,NULL AS after_role,NULL AS before_status,NULL AS after_status FROM workspace_installation_audit_events ${window}),
    recent AS (SELECT * FROM membership UNION ALL SELECT * FROM passkeys UNION ALL SELECT * FROM recoveries UNION ALL SELECT * FROM ownership
      ORDER BY created_at DESC,id DESC LIMIT ${pageSize + 1})
    SELECT e.id,e.actor_id AS actorId,actor.display_name AS actorName,e.action,
    e.target_id AS targetId,COALESCE(e.target_name,target.display_name) AS targetName,e.outcome,e.created_at AS createdAt,
    e.before_role AS beforeRole,e.after_role AS afterRole,e.before_status AS beforeStatus,e.after_status AS afterStatus
    FROM workspace_members reader CROSS JOIN recent e
    LEFT JOIN workspace_members actor ON actor.id=e.actor_id
    LEFT JOIN workspace_invitations i ON e.action LIKE 'invitation.%' AND i.id=e.target_id
    LEFT JOIN workspace_members target ON target.id=CASE
      WHEN e.action LIKE 'member.%' OR e.action LIKE 'passkey.%' OR e.action LIKE 'recovery.%' OR e.action LIKE 'ownership.%' THEN e.target_id
      WHEN e.action='invitation.redeemed' THEN e.actor_id
      WHEN i.member_id IS NOT NULL THEN i.member_id
      WHEN e.action='invitation.created' THEN (
        SELECT MIN(actor_id) FROM workspace_audit_events
        WHERE target_id=e.target_id AND action='invitation.redeemed' HAVING MIN(actor_id)=MAX(actor_id))
      END
    WHERE reader.id=?1 AND reader.role='owner' AND reader.status='active'
    ORDER BY e.created_at DESC,e.id DESC`);
  const parameters = match ? [actorId, retentionMs, Number(match[1]), match[2]] : [actorId, retentionMs];
  const { results } = await statement.bind(...parameters).all<WorkspaceAuditEvent>();
  const events = results.slice(0, pageSize);
  const last = events[pageSize - 1];
  const nextCursor = results.length > pageSize ? `${last.createdAt}.${last.id}` : null;
  return { events, nextCursor };
}
