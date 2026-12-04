import { passkeyAuthenticationOptions } from './passkeys.ts';
import type { MemberChange } from './workspace-member-administration.ts';

const approvalSeconds = 120;

export async function beginMemberReauth(db: D1Database, origin: string, actorId: string, sessionHash: string, change: MemberChange) {
  const options = await passkeyAuthenticationOptions(origin);
  const saved = await db.prepare(`
    INSERT INTO workspace_member_reauth(
      session_hash,actor_id,origin,challenge,member_id,action,role,expected_role,expected_status,expires_at
    )
    SELECT ?1,?2,?3,?4,id,?6,?7,?8,?9,?10 FROM workspace_members
    WHERE id=?5 AND role=?8 AND status=?9
    ON CONFLICT(session_hash) DO UPDATE SET
      actor_id=excluded.actor_id,origin=excluded.origin,challenge=excluded.challenge,
      member_id=excluded.member_id,action=excluded.action,role=excluded.role,expected_role=excluded.expected_role,
      expected_status=excluded.expected_status,expires_at=excluded.expires_at
    RETURNING member_id`).bind(
    sessionHash,actorId,origin,options.challenge,change.memberId,change.action,change.role,
    change.expectedRole,change.expectedStatus,Date.now()+approvalSeconds*1000
  ).first();
  return saved ? { ...options, timeout:approvalSeconds*1000 } : null;
}

export function consumeMemberReauth(db: D1Database, origin: string, actorId: string, sessionHash: string) {
  return db.prepare(`DELETE FROM workspace_member_reauth
    WHERE session_hash=? AND actor_id=? AND origin=? AND expires_at>?
    RETURNING challenge,member_id AS memberId,action,role,expected_role AS expectedRole,expected_status AS expectedStatus`)
    .bind(sessionHash,actorId,origin,Date.now()).first<MemberChange & { challenge: string }>();
}

export function expireMemberReauth(db: D1Database, now: number) {
  return db.prepare(`DELETE FROM workspace_member_reauth WHERE session_hash IN (
    SELECT session_hash FROM workspace_member_reauth WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(now);
}
