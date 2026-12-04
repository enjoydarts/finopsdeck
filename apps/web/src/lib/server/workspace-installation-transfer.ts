import { createToken, isToken } from '../../../../../packages/core/src/security.ts';
import type { VerifiedPasskey } from './passkeys.ts';

export type InstallationTransferOperation =
  | {action:'propose';targetId:string}
  | {action:'cancel'|'accept';transferId:string};

export interface InstallationTransferActor {
  memberId:string;
  sessionHash:string;
  origin:string;
}

export interface InstallationTransferChallenge extends InstallationTransferActor {
  action:InstallationTransferOperation['action'];
  targetId:string;
  transferId:string;
  challenge:string;
  expiresAt:number;
}

export function parseInstallationTransferOperation(value:unknown):InstallationTransferOperation|null {
  if (!value || typeof value!=='object') return null;
  const {action,targetId,transferId} = value as Record<string, unknown>;
  if (action==='propose' && transferId===undefined && (targetId==='bootstrap-owner' || isToken(targetId)))
    return {action,targetId};
  if ((action==='cancel' || action==='accept') && targetId===undefined && isToken(transferId))
    return {action,transferId};
  return null;
}

const now = "CAST(unixepoch('subsec')*1000 AS INTEGER)";

// `op` is supplied by the server at issuance and by the stored challenge at consumption and commit.
const eligibleParties = `JOIN workspace_installation_authority a ON a.id=1
  JOIN workspace_members f ON f.id=a.owner_id
  JOIN workspace_members r ON r.id=op.target_id AND r.id<>f.id
  JOIN outbound_oauth_owner_sessions s ON s.owner_id=op.actor_id AND s.token_hash=op.session_hash
  WHERE s.origin=op.origin AND s.expires_at>${now}
    AND op.actor_id=CASE op.action WHEN 'accept' THEN r.id ELSE f.id END
    AND EXISTS (SELECT 1 FROM workspace_installation_owner_keys k WHERE k.owner_id=f.id AND k.origin=s.origin)
    AND EXISTS (SELECT 1 FROM workspace_installation_owner_keys k WHERE k.owner_id=r.id AND k.origin=s.origin)
    AND CASE WHEN op.action='propose' THEN NOT EXISTS (SELECT 1 FROM workspace_live_installation_transfers)
      ELSE EXISTS (SELECT 1 FROM workspace_live_installation_transfers t WHERE t.id=op.transfer_id AND t.target_id=r.id) END`;

const liveChallenge = `FROM workspace_installation_challenges op ${eligibleParties}
  AND a.generation=op.generation AND f.mcp_grant_epoch=op.from_epoch AND r.mcp_grant_epoch=op.target_epoch
  AND f.recovery_revision=op.from_revision AND r.recovery_revision=op.target_revision
  AND op.expires_at>${now} AND op.actor_id=?1 AND op.session_hash=?2 AND op.origin=?3`;

export async function saveInstallationTransferChallenge(
  db:D1Database, actor:InstallationTransferActor, operation:InstallationTransferOperation, challenge:string
):Promise<boolean> {
  const op = parseInstallationTransferOperation(operation);
  if (!op) return false;
  const transferId = op.action==='propose' ? createToken() : op.transferId;
  const targetId = op.action==='propose' ? op.targetId : null;
  const result = await db.prepare(`WITH requested(actor_id,session_hash,origin,action,transfer_id,target_id) AS (
      SELECT ?1,?2,?3,?4,?5,COALESCE(?6,(SELECT target_id FROM workspace_installation_transfers WHERE id=?5))
    ) INSERT OR REPLACE INTO workspace_installation_challenges
    (session_hash,actor_id,origin,action,transfer_id,target_id,generation,from_epoch,target_epoch,
      from_revision,target_revision,challenge,expires_at)
    SELECT op.session_hash,op.actor_id,op.origin,op.action,op.transfer_id,r.id,a.generation,f.mcp_grant_epoch,
      r.mcp_grant_epoch,f.recovery_revision,r.recovery_revision,?7,${now}+120000 FROM requested op ${eligibleParties}
    RETURNING session_hash`).bind(actor.memberId,actor.sessionHash,actor.origin,op.action,transferId,targetId,challenge).first();
  return result!==null;
}

export async function consumeInstallationTransferChallenge(db:D1Database, actor:InstallationTransferActor) {
  // Reserve once before verifying the assertion. The commit must still match this exact reservation.
  return db.prepare(`UPDATE workspace_installation_challenges SET consumed=1
    WHERE session_hash IN (SELECT op.session_hash ${liveChallenge} AND op.consumed=0)
    RETURNING actor_id AS memberId,session_hash AS sessionHash,origin,action,target_id AS targetId,
      transfer_id AS transferId,challenge,expires_at AS expiresAt`)
    .bind(actor.memberId,actor.sessionHash,actor.origin).first<InstallationTransferChallenge>();
}

export async function finalizeInstallationTransfer(
  db:D1Database, actor:InstallationTransferActor, snapshot:InstallationTransferChallenge, proof:VerifiedPasskey, newAccessHash?:string
):Promise<boolean> {
  if (!proof || proof.memberId!==actor.memberId || proof.origin!==actor.origin
    || snapshot.memberId!==actor.memberId || snapshot.origin!==actor.origin || snapshot.sessionHash!==actor.sessionHash) return false;
  if (snapshot.action==='accept' ? !isToken(newAccessHash) : newAccessHash!==undefined) return false;
  const eventId = crypto.randomUUID();
  const claim = 'FROM workspace_installation_audit_events WHERE id=?1';
  const statements = [
    db.prepare(`INSERT INTO workspace_installation_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
      SELECT ?4,op.actor_id,CASE op.action WHEN 'propose' THEN 'ownership.proposed' WHEN 'cancel' THEN 'ownership.canceled'
        ELSE 'ownership.transferred' END,CASE op.action WHEN 'accept' THEN f.id ELSE r.id END,
        CASE op.action WHEN 'accept' THEN f.display_name ELSE r.display_name END,'success',${now}
      ${liveChallenge} AND op.consumed=1 AND op.action=?5 AND op.transfer_id=?6 AND op.target_id=?7 AND op.challenge=?8
      AND EXISTS (SELECT 1 FROM workspace_installation_owner_keys k WHERE k.owner_id=op.actor_id AND k.origin=op.origin
        AND k.credential_id=?9 AND k.public_key=?10)
      AND (op.action<>'accept' OR a.access_hash<>?11) RETURNING id`)
      .bind(actor.memberId,actor.sessionHash,actor.origin,eventId,snapshot.action,snapshot.transferId,snapshot.targetId,
        snapshot.challenge,proof.credentialId,proof.publicKey,newAccessHash??null)
  ];
  if (snapshot.action==='propose') {
    statements.push(db.prepare(`INSERT OR REPLACE INTO workspace_installation_transfers
      (slot,id,from_id,target_id,origin,generation,from_epoch,target_epoch,from_revision,target_revision,
        proposer_credential_id,proposer_public_key,expires_at)
      SELECT 1,c.transfer_id,e.actor_id,e.target_id,c.origin,c.generation,c.from_epoch,c.target_epoch,c.from_revision,
        c.target_revision,?3,?4,e.created_at+1800000 FROM workspace_installation_audit_events e
        JOIN workspace_installation_challenges c ON c.session_hash=?2 WHERE e.id=?1`)
      .bind(eventId,actor.sessionHash,proof.credentialId,proof.publicKey));
  } else {
    statements.push(db.prepare(`DELETE FROM workspace_installation_transfers WHERE id=?2 AND EXISTS (SELECT 1 ${claim})`)
      .bind(eventId,snapshot.transferId));
  }
  if (snapshot.action==='accept') {
    const participants = `SELECT actor_id ${claim} UNION ALL SELECT target_id ${claim}`;
    statements.push(
      db.prepare(`UPDATE workspace_installation_authority SET owner_id=(SELECT actor_id ${claim}),access_hash=?2,
        generation=generation+1 WHERE id=1 AND owner_id=(SELECT target_id ${claim})`).bind(eventId,newAccessHash!),
      db.prepare(`UPDATE admin SET access_hash='retired' WHERE id=1 AND EXISTS (SELECT 1 ${claim})`).bind(eventId),
      db.prepare(`UPDATE workspace_members SET mcp_grant_epoch=mcp_grant_epoch+(id=(SELECT target_id ${claim})),
        recovery_revision=recovery_revision+1 WHERE id IN (${participants})`).bind(eventId),
      db.prepare(`DELETE FROM sessions WHERE admin_id IN (
        SELECT bootstrap_admin_id FROM workspace_members WHERE id IN (${participants}) AND bootstrap_admin_id IS NOT NULL)`).bind(eventId),
      db.prepare(`DELETE FROM workspace_member_sessions WHERE member_id IN (${participants})`).bind(eventId)
    );
  }
  statements.push(db.prepare(`DELETE FROM workspace_installation_challenges WHERE session_hash=? AND challenge=?
    AND transfer_id=? AND consumed=1`).bind(actor.sessionHash,snapshot.challenge,snapshot.transferId));
  const [result] = await db.batch(statements);
  return result.results.length===1;
}

interface Candidate {
  id:string;
  displayName:string|null;
}
interface PendingTransfer {
  id:string;
  fromId:string;
  fromName:string|null;
  targetId:string;
  targetName:string|null;
  expiresAt:number;
}

export async function readInstallationTransferForOwner(db:D1Database, actorId:string, origin:string) {
  const authority = `FROM workspace_installation_authority a JOIN admin site ON site.id=a.id AND site.canonical_origin=?2
    JOIN workspace_members actor ON actor.id=?1 AND actor.role='owner' AND actor.status='active'
    JOIN workspace_members f ON f.id=a.owner_id`;
  const [custody,candidates,proposal] = await db.batch([
    db.prepare(`SELECT f.id AS custodianId,f.display_name AS custodianName ${authority} WHERE a.id=1`).bind(actorId,origin),
    db.prepare(`SELECT r.id,r.display_name AS displayName ${authority} JOIN workspace_members r ON r.id<>f.id
      WHERE a.owner_id=actor.id AND r.role='owner' AND r.status='active'
      AND EXISTS (SELECT 1 FROM workspace_installation_owner_keys k WHERE k.owner_id=r.id AND k.origin=?2)
      ORDER BY r.display_name,r.id LIMIT 50`).bind(actorId,origin),
    db.prepare(`SELECT t.id,t.from_id AS fromId,f.display_name AS fromName,t.target_id AS targetId,
      r.display_name AS targetName,t.expires_at AS expiresAt ${authority}
      JOIN workspace_live_installation_transfers t ON t.from_id=f.id JOIN workspace_members r ON r.id=t.target_id
      WHERE actor.id IN (t.from_id,t.target_id)`).bind(actorId,origin)
  ]);
  const holder = custody.results[0] as {custodianId:string;custodianName:string|null}|undefined;
  const pending = proposal.results[0] as PendingTransfer|undefined;
  return {
    custodianId: holder?.custodianId ?? null,
    custodianName: holder?.custodianName ?? null,
    candidates: candidates.results as Candidate[],
    pending: pending ?? null
  };
}

export function installationTransferCleanup(db:D1Database, time:number):D1PreparedStatement[] {
  return [
    db.prepare(`DELETE FROM workspace_installation_challenges WHERE session_hash IN (
      SELECT session_hash FROM workspace_installation_challenges WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(time),
    db.prepare('DELETE FROM workspace_installation_transfers WHERE slot=1 AND expires_at<=?').bind(time),
    db.prepare(`DELETE FROM workspace_installation_audit_events WHERE id IN (
      SELECT id FROM workspace_installation_audit_events WHERE created_at<=? ORDER BY created_at,id LIMIT 20)`).bind(time-90*86_400_000)
  ];
}
