import { createToken, digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import { listMemberPasskeys } from './member-passkey-store.ts';
import type { VerifiedPasskey } from './passkeys.ts';
import type { WorkspaceRole } from './workspace-permissions.ts';

export interface RecoveryActor {
  memberId: string;
  sessionHash: string;
}
export interface RecoveryOperation {
  action: 'issue' | 'revoke';
  targetId: string;
  recoveryId: string | null;
}
export interface RecoveryApproval extends RecoveryOperation {
  actorId: string;
  sessionHash: string;
  origin: string;
  issuerEpoch: number;
  targetRevision: number;
  targetRole: WorkspaceRole;
  expiresAt: number;
}
export interface PendingRecoveryEnrollment {
  recoveryId: string;
  memberId: string;
  challenge: string;
  expiresAt: number;
}
interface RecoveryRequest {
  id: string;
  memberId: string;
  displayName: string | null;
  expiresAt: number;
}

const now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const requests = `workspace_passkey_recoveries r JOIN workspace_members m ON m.id=r.member_id
  JOIN workspace_members issuer ON issuer.id=r.issuer_id JOIN admin site ON site.id=1`;
const custodian = '(SELECT owner_id FROM workspace_installation_authority WHERE id=1)';
const liveRequest = `r.expires_at>${now} AND m.status='active' AND m.id<>${custodian}
  AND m.recovery_revision=r.target_revision AND m.role=r.target_role AND site.canonical_origin=r.origin
  AND issuer.status='active' AND issuer.role='owner' AND issuer.mcp_grant_epoch=r.issuer_epoch`;

export function parseRecoveryOperation(input: unknown): RecoveryOperation | null {
  if (typeof input !== 'object' || input === null) return null;
  const {action,targetId,recoveryId} = input as Partial<RecoveryOperation>;
  if (targetId!=='bootstrap-owner' && !isToken(targetId)) return null;
  if (action==='issue' && recoveryId==null) return {action,targetId,recoveryId:null};
  if (action==='revoke' && isToken(recoveryId)) return {action,targetId,recoveryId};
  return null;
}

// The same predicates authorize both challenge issuance and the eventual mutation.
const ownerAndTarget = `FROM workspace_members actor JOIN workspace_members target ON target.id=?3
  JOIN admin site ON site.id=1 WHERE actor.id=?1 AND actor.role='owner' AND actor.status='active'
  AND (EXISTS (SELECT 1 FROM sessions WHERE token_hash=?2 AND admin_id=actor.bootstrap_admin_id AND expires_at>${now})
    OR EXISTS (SELECT 1 FROM workspace_member_sessions WHERE token_hash=?2 AND member_id=actor.id AND expires_at>${now}))
  AND target.id<>actor.id AND target.status='active' AND target.id<>${custodian}
  AND (?4='issue' OR EXISTS (SELECT 1 FROM ${requests} WHERE r.id=?5 AND r.member_id=target.id AND ${liveRequest}))`;
const currentSnapshot = `${ownerAndTarget} AND actor.mcp_grant_epoch=?6 AND target.recovery_revision=?7
  AND target.role=?8 AND site.canonical_origin=?9 AND ?10>${now}`;

export async function readRecoveryApproval(db: D1Database, actor: RecoveryActor, operation: RecoveryOperation) {
  if (!parseRecoveryOperation(operation)) return null;
  return db.prepare(`SELECT actor.id AS actorId,?2 AS sessionHash,site.canonical_origin AS origin,
    actor.mcp_grant_epoch AS issuerEpoch,target.recovery_revision AS targetRevision,target.role AS targetRole,
    target.id AS targetId,?4 AS action,?5 AS recoveryId,${now}+120000 AS expiresAt ${ownerAndTarget}`)
    .bind(actor.memberId,actor.sessionHash,operation.targetId,operation.action,operation.recoveryId).first<RecoveryApproval>();
}

function snapshotParameters(actor: RecoveryActor, approval: RecoveryApproval) {
  return [actor.memberId,actor.sessionHash,approval.targetId,approval.action,approval.recoveryId,
    approval.issuerEpoch,approval.targetRevision,approval.targetRole,approval.origin,approval.expiresAt];
}

function matchesActor(actor: RecoveryActor, approval: RecoveryApproval) {
  return actor.memberId===approval.actorId && actor.sessionHash===approval.sessionHash && !!parseRecoveryOperation(approval);
}

export async function saveRecoveryApproval(
  db: D1Database, actor: RecoveryActor, origin: string, approval: RecoveryApproval, challenge: string
): Promise<boolean> {
  if (approval.origin!==origin || !matchesActor(actor,approval)) return false;
  const row = await db.prepare(`INSERT OR REPLACE INTO workspace_recovery_approvals
    (session_hash,actor_id,origin,issuer_epoch,action,target_id,target_revision,target_role,recovery_id,challenge,expires_at)
    SELECT ?2,actor.id,?9,?6,?4,target.id,?7,?8,?5,?11,?10 ${currentSnapshot} RETURNING session_hash`)
    .bind(...snapshotParameters(actor,approval),challenge).first();
  return row!==null;
}

export async function consumeRecoveryApproval(db: D1Database, actor: RecoveryActor, origin: string) {
  const row = await db.prepare(`DELETE FROM workspace_recovery_approvals
    WHERE actor_id=? AND session_hash=? AND origin=? AND expires_at>${now}
    RETURNING actor_id AS actorId,session_hash AS sessionHash,origin,issuer_epoch AS issuerEpoch,
    action,target_id AS targetId,target_revision AS targetRevision,target_role AS targetRole,recovery_id AS recoveryId,
    expires_at AS expiresAt,challenge`)
    .bind(actor.memberId,actor.sessionHash,origin).first<RecoveryApproval & {challenge:string}>();
  if (!row) return null;
  const {challenge,...approval} = row;
  const current = await db.prepare(`SELECT 1 ${currentSnapshot}`).bind(...snapshotParameters(actor,approval)).first();
  return current ? {approval,challenge} : null;
}

export async function performRecoveryOperation(
  db: D1Database, actor: RecoveryActor, approval: RecoveryApproval, proof?: VerifiedPasskey
): Promise<{ok:true;code?:string}|{ok:false}> {
  if (!matchesActor(actor,approval)) return {ok:false};
  if (proof !== undefined && (proof?.memberId!==actor.memberId || proof.origin!==approval.origin)) return {ok:false};
  const eventId = crypto.randomUUID();
  const issuing = approval.action==='issue';
  // A passkey must still be the verified key at commit. The installation key is scoped to its current custodian.
  const authorizingKey = proof
    ? `(EXISTS (SELECT 1 FROM passkeys p WHERE p.id=?13 AND p.public_key=?14 AND p.origin=?9 AND p.admin_id=actor.bootstrap_admin_id)
      OR EXISTS (SELECT 1 FROM workspace_member_passkeys p WHERE p.id=?13 AND p.public_key=?14 AND p.origin=?9 AND p.member_id=actor.id))`
    : 'EXISTS (SELECT 1 FROM workspace_installation_authority WHERE id=1 AND owner_id=actor.id)';
  const statements = [
    db.prepare(`INSERT INTO workspace_recovery_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
      SELECT ?11,actor.id,?12,target.id,target.display_name,'success',${now} ${currentSnapshot} AND ${authorizingKey} RETURNING id`)
      .bind(...snapshotParameters(actor,approval),eventId,issuing?'recovery.issued':'recovery.revoked',
        ...(proof ? [proof.credentialId,proof.publicKey] : [])),
    // Issuing a new code supersedes the old one and its browser challenge in this transaction.
    db.prepare(`DELETE FROM workspace_passkey_recoveries WHERE member_id=(
      SELECT target_id FROM workspace_recovery_audit_events WHERE id=?)`).bind(eventId)
  ];
  const code = issuing ? createToken() : undefined;
  if (code) {
    statements.push(db.prepare(`INSERT INTO workspace_passkey_recoveries
      (id,member_id,code_hash,origin,target_revision,target_role,issuer_id,issuer_epoch,expires_at)
      SELECT ?,target_id,?,?,?,?,actor_id,?,created_at+1800000 FROM workspace_recovery_audit_events WHERE id=?`)
      .bind(createToken(),await digestToken(code),approval.origin,approval.targetRevision,approval.targetRole,approval.issuerEpoch,eventId));
  }
  const [claim] = await db.batch(statements);
  if (!claim.results.length) return {ok:false};
  return code ? {ok:true,code} : {ok:true};
}

export async function listRecoveryRequests(db: D1Database, ownerId: string) {
  return (await db.prepare(`SELECT r.id,r.member_id AS memberId,m.display_name AS displayName,r.expires_at AS expiresAt
    FROM ${requests} WHERE ${liveRequest} AND EXISTS (SELECT 1 FROM workspace_members
      WHERE id=? AND role='owner' AND status='active') ORDER BY r.expires_at DESC,r.id LIMIT 50`)
    .bind(ownerId).all<RecoveryRequest>()).results;
}

export async function startRecoveryEnrollment<T extends {challenge:string}>(
  db: D1Database, code: unknown, origin: string, binding: string,
  build: (account:{id:string;displayName:string;credentialIds:string[]})=>Promise<T>
): Promise<T|null> {
  if (!isToken(code) || !isToken(binding)) return null;
  const hash = await digestToken(code);
  const eligible = `FROM ${requests} WHERE r.code_hash=?1 AND r.origin=?2 AND ${liveRequest}`;
  const userHandle = 'CASE WHEN m.bootstrap_admin_id IS NULL THEN m.id ELSE (SELECT user_handle FROM passkey_accounts WHERE admin_id=m.bootstrap_admin_id) END';
  const member = await db.prepare(`SELECT m.id,m.display_name AS displayName,${userHandle} AS userHandle ${eligible}`).bind(hash,origin)
    .first<{id:string;displayName:string|null;userHandle:string|null}>();
  if (!member?.userHandle) return null;
  const keys = await listMemberPasskeys(db,member.id,origin);
  const options = await build({id:member.userHandle,displayName:member.displayName ?? member.id,credentialIds:keys.map(key=>key.id)});
  const stored = await db.prepare(`INSERT INTO workspace_recovery_challenges(recovery_id,binding_hash,origin,challenge,expires_at)
    SELECT r.id,?3,?2,?4,MIN(r.expires_at,${now}+300000) ${eligible} AND m.id=?5 AND ${userHandle}=?6
    ON CONFLICT(recovery_id) DO UPDATE SET binding_hash=excluded.binding_hash,origin=excluded.origin,
      challenge=excluded.challenge,expires_at=excluded.expires_at RETURNING recovery_id`)
    .bind(hash,origin,await digestToken(binding),options.challenge,member.id,member.userHandle).first();
  return stored ? options : null;
}

export async function consumeRecoveryEnrollment(db: D1Database, binding: unknown, origin: string) {
  if (!isToken(binding)) return null;
  return db.prepare(`DELETE FROM workspace_recovery_challenges WHERE binding_hash=?1 AND origin=?2 AND expires_at>${now}
    AND EXISTS (SELECT 1 FROM ${requests} WHERE r.id=workspace_recovery_challenges.recovery_id AND r.origin=?2 AND ${liveRequest})
    RETURNING recovery_id AS recoveryId,challenge,expires_at AS expiresAt,
    (SELECT member_id FROM workspace_passkey_recoveries WHERE id=workspace_recovery_challenges.recovery_id) AS memberId`)
    .bind(await digestToken(binding),origin).first<PendingRecoveryEnrollment>();
}

export async function completeWorkspaceRecovery(
  db: D1Database, pending: PendingRecoveryEnrollment, origin: string,
  credential: {id:string;publicKey:string;counter:number}, session: {hash:string;expiresAt:number}
): Promise<boolean> {
  const eventId = crypto.randomUUID();
  const claim = 'FROM workspace_recovery_audit_events WHERE id=?1';
  // The event identifies this transaction's successful claim for all following writes.
  const statements = [
    db.prepare(`INSERT INTO workspace_recovery_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
      SELECT ?1,m.id,'recovery.completed',m.id,m.display_name,'success',${now} FROM ${requests}
      WHERE r.id=?2 AND m.id=?3 AND r.origin=?4 AND ${liveRequest}
      AND NOT EXISTS (SELECT 1 FROM passkeys WHERE id=?5)
      AND NOT EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?5)
      AND NOT EXISTS (SELECT 1 FROM sessions WHERE token_hash=?6)
      AND NOT EXISTS (SELECT 1 FROM workspace_member_sessions WHERE token_hash=?6)
      AND ?7>${now} AND ?8>${now} RETURNING id`)
      .bind(eventId,pending.recoveryId,pending.memberId,origin,credential.id,session.hash,session.expiresAt,pending.expiresAt),
    db.prepare(`DELETE FROM workspace_passkey_recoveries WHERE member_id=(SELECT target_id ${claim})`).bind(eventId),
    db.prepare(`UPDATE workspace_members SET recovery_revision=recovery_revision+1,
      mcp_grant_epoch=mcp_grant_epoch+(role='owner') WHERE id=(SELECT target_id ${claim})`).bind(eventId)
  ];
  if (pending.memberId==='bootstrap-owner') {
    // Keep the existing WebAuthn user handle and a label chosen by this member. Insert before
    // deleting the old credentials so the label and replacement are captured in one transaction.
    statements.push(
      db.prepare(`INSERT INTO passkeys(id,admin_id,origin,public_key,sign_count,label,created_at)
        SELECT ?2,1,?3,?4,?5,COALESCE((SELECT label FROM passkeys WHERE admin_id=1 AND origin=?3
          ORDER BY created_at DESC,id LIMIT 1),target_name,target_id),created_at ${claim}`)
        .bind(eventId,credential.id,origin,credential.publicKey,credential.counter),
      db.prepare(`DELETE FROM passkeys WHERE admin_id=1 AND id<>?2 AND EXISTS (SELECT 1 ${claim})`).bind(eventId,credential.id),
      db.prepare(`DELETE FROM sessions WHERE admin_id=1 AND EXISTS (SELECT 1 ${claim})`).bind(eventId),
      db.prepare(`INSERT INTO sessions(token_hash,admin_id,expires_at,installation_generation)
        SELECT ?2,1,?3,(SELECT generation FROM workspace_installation_authority WHERE id=1) ${claim}`)
        .bind(eventId,session.hash,session.expiresAt)
    );
  } else {
    statements.push(
      db.prepare(`DELETE FROM workspace_member_passkeys WHERE member_id=(SELECT target_id ${claim})`).bind(eventId),
      db.prepare(`DELETE FROM workspace_member_sessions WHERE member_id=(SELECT target_id ${claim})`).bind(eventId),
      db.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at)
        SELECT ?2,target_id,?3,?4,?5,created_at ${claim}`).bind(eventId,credential.id,origin,credential.publicKey,credential.counter),
      db.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
        SELECT ?2,target_id,?3 ${claim}`).bind(eventId,session.hash,session.expiresAt)
    );
  }
  const [claimed] = await db.batch(statements);
  return claimed.results.length===1;
}

export function workspaceRecoveryCleanup(db: D1Database, time: number): D1PreparedStatement[] {
  return [
    db.prepare(`DELETE FROM workspace_recovery_approvals WHERE session_hash IN (
      SELECT session_hash FROM workspace_recovery_approvals WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(time),
    db.prepare(`DELETE FROM workspace_recovery_challenges WHERE recovery_id IN (
      SELECT recovery_id FROM workspace_recovery_challenges WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(time),
    // Avoid cascading beyond this batch's challenge deletion budget.
    db.prepare(`DELETE FROM workspace_passkey_recoveries WHERE id IN (
      SELECT id FROM workspace_passkey_recoveries WHERE expires_at<=? ORDER BY expires_at LIMIT 20)
      AND NOT EXISTS (SELECT 1 FROM workspace_recovery_challenges WHERE recovery_id=workspace_passkey_recoveries.id)`).bind(time),
    db.prepare(`DELETE FROM workspace_recovery_audit_events WHERE id IN (
      SELECT id FROM workspace_recovery_audit_events WHERE created_at<=? ORDER BY created_at,id LIMIT 20)`).bind(time-90*86_400_000)
  ];
}
