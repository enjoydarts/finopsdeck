import type { Locale } from '$lib/i18n';
import { createToken, digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import type { WorkspaceRole } from './workspace-permissions.ts';

const day = 86_400_000;
const maxInvitations = 20;
const maxMembers = 50;
const challengeLifetime = 5 * 60_000;
const auditRetention = 90 * day;

// Use database time for expiry checks, including time spent generating options or waiting for a write.
const now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const activeOwner = "SELECT 1 FROM workspace_members WHERE id=?1 AND role='owner' AND status='active'";
const enrolled = "status IN ('active','suspended')";
const pending = `i.operation_id IS NULL AND i.expires_at>${now} AND m.status='pending' AND m.role=i.role`;
const pendingInvitations = 'workspace_invitations i JOIN workspace_members m ON m.id=i.member_id';

type InviteRole = 'admin' | 'viewer';
type Creation = { status: 'created'; code: string } | { status: 'invalid' | 'limit' | 'forbidden' };
interface Invitation {
  id: string;
  displayName: string;
  role: InviteRole;
  expiresAt: number;
}
interface Member {
  id: string;
  displayName: string | null;
  role: WorkspaceRole;
  status: 'active' | 'suspended';
}
interface PendingChallenge {
  memberId: string;
  inviteId: string;
  challenge: string;
}

export async function listWorkspaceMembers(db: D1Database, actorId: string) {
  return (await db.prepare(`SELECT id,display_name AS displayName,role,status FROM workspace_members
    WHERE ${enrolled} AND EXISTS (${activeOwner})
    ORDER BY role='owner' DESC,display_name,id LIMIT ?2`).bind(actorId, maxMembers).all<Member>()).results;
}

export async function listWorkspaceInvitations(db: D1Database, actorId: string) {
  return (await db.prepare(`SELECT i.id,m.display_name AS displayName,i.role,i.expires_at AS expiresAt
    FROM ${pendingInvitations} WHERE ${pending} AND EXISTS (${activeOwner})
    ORDER BY i.expires_at DESC,i.id LIMIT ?2`).bind(actorId, maxInvitations).all<Invitation>()).results;
}

export async function createWorkspaceInvitation(
  db: D1Database, actorId: string, displayName: unknown, role: unknown
): Promise<Creation> {
  const name = typeof displayName === 'string' ? displayName.trim() : '';
  if (!name || name.length > 80 || /\p{Cc}/u.test(name) || (role !== 'admin' && role !== 'viewer')) return { status: 'invalid' };
  const memberId = createToken();
  const inviteId = createToken();
  const code = createToken();
  const codeHash = await digestToken(code);
  // Expired reservations stop counting immediately, even when housekeeping lags.
  const batch = await db.batch([
    db.prepare(`WITH live AS (SELECT COUNT(*) AS n FROM (
        SELECT 1 FROM workspace_invitations WHERE operation_id IS NULL AND expires_at>${now} LIMIT ?5))
      INSERT INTO workspace_members(id,display_name,role,status,locale,time_zone,display_currency,created_at,theme)
      SELECT ?2,?3,?4,'pending',m.locale,m.time_zone,m.display_currency,strftime('%Y-%m-%dT%H:%M:%fZ','now'),'system'
      FROM workspace_members m,live WHERE m.id=?1 AND m.role='owner' AND m.status='active'
      AND live.n<?5 AND live.n+(SELECT COUNT(*) FROM (SELECT 1 FROM workspace_members WHERE ${enrolled} LIMIT ?6))<?6`)
      .bind(actorId, memberId, name, role, maxInvitations, maxMembers),
    db.prepare(`INSERT INTO workspace_invitations(id,member_id,role,code_hash,expires_at)
      SELECT ?1,id,role,?3,${now}+?4 FROM workspace_members WHERE id=?2 AND status='pending'`)
      .bind(inviteId, memberId, codeHash, day),
    db.prepare(`INSERT INTO workspace_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
      SELECT ?1,?2,'invitation.created',i.id,m.display_name,'success',${now} FROM ${pendingInvitations} WHERE i.id=?3`)
      .bind(crypto.randomUUID(), actorId, inviteId),
    db.prepare(activeOwner).bind(actorId)
  ]);
  if (batch[0].meta.changes === 1) return { status: 'created', code };
  return { status: batch[3].results.length ? 'limit' : 'forbidden' };
}

export async function revokeWorkspaceInvitation(db: D1Database, actorId: string, inviteId: unknown): Promise<boolean> {
  if (!isToken(inviteId)) return false;
  const operation = crypto.randomUUID();
  const [claimed] = await db.batch([
    db.prepare(`UPDATE workspace_invitations SET operation_id=?3 WHERE id=?2 AND EXISTS (${activeOwner})
      AND id IN (SELECT i.id FROM ${pendingInvitations} WHERE i.id=?2 AND ${pending})`).bind(actorId, inviteId, operation),
    db.prepare(`INSERT INTO workspace_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
      SELECT ?1,?2,'invitation.revoked',i.id,m.display_name,'success',${now} FROM ${pendingInvitations} WHERE i.operation_id=?1`)
      .bind(operation, actorId),
    db.prepare('DELETE FROM workspace_invitations WHERE operation_id=?').bind(operation)
  ]);
  return claimed.meta.changes === 1;
}

export async function createInviteChallenge<T extends { challenge: string }>(
  db: D1Database, code: unknown, origin: string, browserBinding: string,
  build: (member: { id: string; displayName: string }) => Promise<T>
): Promise<T | null> {
  if (!isToken(code) || !isToken(browserBinding)) return null;
  const codeHash = await digestToken(code);
  const eligible = `FROM ${pendingInvitations} WHERE i.code_hash=?1 AND ${pending}
    AND EXISTS (SELECT 1 FROM admin WHERE id=1 AND canonical_origin=?2)`;
  const member = await db.prepare(`SELECT m.id,m.display_name AS displayName ${eligible}`)
    .bind(codeHash, origin).first<{ id: string; displayName: string }>();
  if (!member) return null;
  const options = await build(member);
  // Keep one challenge per invite. Restarting enrollment replaces the prior browser binding.
  const stored = await db.prepare(`INSERT INTO workspace_invite_challenges(invite_id,binding_hash,origin,challenge,expires_at)
    SELECT i.id,?3,?2,?4,MIN(i.expires_at,${now}+?5) ${eligible} AND m.id=?6
    ON CONFLICT(invite_id) DO UPDATE SET binding_hash=excluded.binding_hash,origin=excluded.origin,
      challenge=excluded.challenge,expires_at=excluded.expires_at`)
    .bind(codeHash, origin, await digestToken(browserBinding), options.challenge, challengeLifetime, member.id).run();
  return stored.meta.changes === 1 ? options : null;
}

export async function consumeInviteChallenge(db: D1Database, browserBinding: unknown, origin: string) {
  if (!isToken(browserBinding)) return null;
  return db.prepare(`DELETE FROM workspace_invite_challenges WHERE binding_hash=?1 AND origin=?2 AND expires_at>${now}
    AND EXISTS (SELECT 1 FROM ${pendingInvitations} WHERE i.id=workspace_invite_challenges.invite_id AND ${pending})
    RETURNING invite_id AS inviteId,challenge,
      (SELECT member_id FROM workspace_invitations WHERE id=workspace_invite_challenges.invite_id) AS memberId`)
    .bind(await digestToken(browserBinding), origin).first<PendingChallenge>();
}

export async function activateWorkspaceInvitation(
  db: D1Database, invitation: Pick<PendingChallenge, 'memberId' | 'inviteId'>, origin: string,
  credential: { id: string; publicKey: string; counter: number }, session: { hash: string; expiresAt: number; locale: Locale }
): Promise<boolean> {
  const operation = crypto.randomUUID();
  // Only this call's successful claim can write credentials, membership, session and audit.
  const claim = 'FROM workspace_invitations WHERE operation_id=?1';
  const [claimed] = await db.batch([
    db.prepare(`UPDATE workspace_invitations SET operation_id=?1 WHERE id=?2
      AND EXISTS (SELECT 1 FROM ${pendingInvitations} WHERE i.id=?2 AND m.id=?3 AND ${pending})
      AND EXISTS (SELECT 1 FROM admin WHERE id=1 AND canonical_origin=?4)
      AND NOT EXISTS (SELECT 1 FROM passkeys WHERE id=?5)
      AND NOT EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?5)`)
      .bind(operation, invitation.inviteId, invitation.memberId, origin, credential.id),
    db.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at)
      SELECT ?2,member_id,?3,?4,?5,${now} ${claim}`)
      .bind(operation, credential.id, origin, credential.publicKey, credential.counter),
    db.prepare(`UPDATE workspace_members SET status='active',locale=?2 WHERE id=(SELECT member_id ${claim})`)
      .bind(operation, session.locale),
    db.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
      SELECT ?2,member_id,?3 ${claim}`).bind(operation, session.hash, session.expiresAt),
    db.prepare(`INSERT INTO workspace_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
      SELECT ?1,m.id,'invitation.redeemed',i.id,m.display_name,'success',${now} FROM ${pendingInvitations} WHERE i.operation_id=?1`).bind(operation)
  ]);
  return claimed.meta.changes === 1;
}

export function workspaceInvitationCleanup(db: D1Database, time: number): D1PreparedStatement[] {
  return [
    db.prepare(`DELETE FROM workspace_invite_challenges WHERE invite_id IN (
      SELECT invite_id FROM workspace_invite_challenges WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(time),
    db.prepare(`DELETE FROM workspace_invitations WHERE id IN (
      SELECT id FROM workspace_invitations WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(time),
    db.prepare(`DELETE FROM workspace_audit_events WHERE id IN (
      SELECT id FROM workspace_audit_events WHERE created_at<=? ORDER BY created_at LIMIT 20)`).bind(time - auditRetention)
  ];
}
