export interface MemberPasskeyContext {
  memberId: string;
  sessionHash: string;
  origin: string;
}

export interface MemberPasskeySummary {
  id: string;
  label: string | null;
  createdAt: number;
}

type Purpose = 'authorize' | 'register';
interface PendingOperation {
  action: 'add' | 'remove';
  challenge: string;
  label: string | null;
  credentialId: string | null;
}
type Challenge = PendingOperation & { purpose: Purpose };
type Credential = { id: string; publicKey: string; counter: number };

const nowMs = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const activeSession = `FROM workspace_members m JOIN workspace_member_sessions s ON s.member_id=m.id
  WHERE m.id=?1 AND m.status='active' AND s.token_hash=?2 AND s.expires_at>${nowMs}`;

export async function listMemberPasskeys(db: D1Database, memberId: string, origin: string): Promise<MemberPasskeySummary[]> {
  const {results} = await db.prepare(`SELECT p.id,p.label,p.created_at AS createdAt
    FROM workspace_member_passkeys p JOIN workspace_members m ON m.id=p.member_id
    WHERE m.id=? AND m.status='active' AND p.origin=? ORDER BY p.created_at DESC,p.id`)
    .bind(memberId,origin).all<MemberPasskeySummary>();
  return results;
}

const hasCapacity = '(SELECT COUNT(*) FROM workspace_member_passkeys WHERE member_id=m.id)<20';

export async function memberHasPasskeyCapacity(db: D1Database, memberId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 FROM workspace_members m WHERE m.id=? AND m.status='active'
    AND m.bootstrap_admin_id IS NULL AND ${hasCapacity}`).bind(memberId).first();
  return row !== null;
}

export async function saveMemberPasskeyChallenge(db: D1Database, context: MemberPasskeyContext, pending: Challenge): Promise<boolean> {
  const row = await db.prepare(`INSERT INTO workspace_member_passkey_challenges
    (session_hash,member_id,origin,purpose,action,challenge,label,credential_id,expires_at)
    SELECT ?2,m.id,?3,?4,?5,?6,?7,?8,${nowMs}+300000 ${activeSession}
    AND (?8 IS NULL OR EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?8 AND member_id=m.id AND origin=?3))
    ON CONFLICT(session_hash,purpose) DO UPDATE SET member_id=excluded.member_id,origin=excluded.origin,
      action=excluded.action,challenge=excluded.challenge,label=excluded.label,
      credential_id=excluded.credential_id,expires_at=excluded.expires_at RETURNING session_hash`)
    .bind(context.memberId,context.sessionHash,context.origin,pending.purpose,pending.action,
      pending.challenge,pending.label,pending.credentialId).first();
  return row !== null;
}

export function consumeMemberPasskeyChallenge(db: D1Database, context: MemberPasskeyContext, purpose: Purpose): Promise<PendingOperation | null> {
  return db.prepare(`DELETE FROM workspace_member_passkey_challenges
    WHERE member_id=?1 AND session_hash=?2 AND origin=?3 AND purpose=?4 AND expires_at>${nowMs}
    AND EXISTS (SELECT 1 ${activeSession})
    RETURNING action,challenge,label,credential_id AS credentialId`)
    .bind(context.memberId,context.sessionHash,context.origin,purpose).first<PendingOperation>();
}

function claimPasskeyChange(db: D1Database, context: MemberPasskeyContext, action: 'passkey.added' | 'passkey.removed',
  eventId: string, authorizingCredentialId: string, credentialId: string) {
  const eligible = action === 'passkey.added'
    ? `NOT EXISTS (SELECT 1 FROM passkeys WHERE id=?6)
       AND NOT EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?6)
       AND ${hasCapacity}`
    : `EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?6 AND member_id=m.id AND origin=?3)
       AND EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE member_id=m.id AND origin=?3 AND id<>?6)`;
  return db.prepare(`INSERT INTO workspace_passkey_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
    SELECT ?5,m.id,?7,m.id,m.display_name,'success',${nowMs} ${activeSession}
    AND EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?4 AND member_id=m.id AND origin=?3)
    AND ${eligible} RETURNING id`)
    .bind(context.memberId,context.sessionHash,context.origin,authorizingCredentialId,eventId,credentialId,action);
}

export async function addMemberPasskey(db: D1Database, context: MemberPasskeyContext, label: string,
  authorizingCredentialId: string, credential: Credential): Promise<boolean> {
  const eventId = crypto.randomUUID();
  const [claim] = await db.batch([
    claimPasskeyChange(db,context,'passkey.added',eventId,authorizingCredentialId,credential.id),
    db.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,label,created_at)
      SELECT ?,target_id,?,?,?,?,created_at FROM workspace_passkey_audit_events WHERE id=?`)
      .bind(credential.id,context.origin,credential.publicKey,credential.counter,label,eventId)
  ]);
  return claim.results.length === 1;
}

export async function removeMemberPasskey(db: D1Database, context: MemberPasskeyContext, id: string,
  authorizingCredentialId: string): Promise<boolean> {
  const eventId = crypto.randomUUID();
  const [claim] = await db.batch([
    claimPasskeyChange(db,context,'passkey.removed',eventId,authorizingCredentialId,id),
    db.prepare(`DELETE FROM workspace_member_passkeys
      WHERE id=? AND member_id=(SELECT target_id FROM workspace_passkey_audit_events WHERE id=?)`).bind(id,eventId)
  ]);
  return claim.results.length === 1;
}

export function expireMemberPasskeyChallenges(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`DELETE FROM workspace_member_passkey_challenges WHERE (session_hash,purpose) IN (
    SELECT session_hash,purpose FROM workspace_member_passkey_challenges WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(now);
}

export function expirePasskeyAuditEvents(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`DELETE FROM workspace_passkey_audit_events WHERE id IN (
    SELECT id FROM workspace_passkey_audit_events WHERE created_at<=? ORDER BY created_at,id LIMIT 20)`)
    .bind(now - 90 * 86_400_000);
}
