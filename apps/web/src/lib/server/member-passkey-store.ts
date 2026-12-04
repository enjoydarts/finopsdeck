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
  authorizingPublicKey?: string | null;
}
type Challenge = PendingOperation & { purpose: Purpose };
type Credential = { id: string; publicKey: string; counter: number };

const nowMs = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
// The WebAuthn account and session storage follow the person's original enrollment.
function storage(memberId: string) {
  if (memberId === 'bootstrap-owner') return {
    keys: 'passkeys', sessions: 'sessions', account: 'admin_id', memberAccount: 'm.bootstrap_admin_id'
  };
  return {
    keys: 'workspace_member_passkeys', sessions: 'workspace_member_sessions', account: 'member_id', memberAccount: 'm.id'
  };
}
type Storage = ReturnType<typeof storage>;

const personalAccount = "(m.bootstrap_admin_id IS NULL OR m.id<>(SELECT owner_id FROM workspace_installation_authority WHERE id=1))";

function activeSession(store: Storage) {
  return `FROM workspace_members m JOIN ${store.sessions} s ON s.${store.account}=${store.memberAccount}
    JOIN admin site ON site.id=1 AND site.canonical_origin=?3
    WHERE m.id=?1 AND m.status='active' AND ${personalAccount} AND s.token_hash=?2 AND s.expires_at>${nowMs}`;
}

function hasCapacity(store: Storage) {
  return `(SELECT COUNT(*) FROM ${store.keys} WHERE ${store.account}=${store.memberAccount})<20`;
}

export async function listMemberPasskeys(db: D1Database, memberId: string, origin: string): Promise<MemberPasskeySummary[]> {
  const store = storage(memberId);
  const {results} = await db.prepare(`SELECT p.id,p.label,p.created_at AS createdAt
    FROM ${store.keys} p JOIN workspace_members m ON ${store.memberAccount}=p.${store.account}
    WHERE m.id=? AND m.status='active' AND p.origin=? ORDER BY p.created_at DESC,p.id`)
    .bind(memberId,origin).all<MemberPasskeySummary>();
  return results;
}

export function memberPasskeyAccount(db: D1Database, memberId: string) {
  return db.prepare(`SELECT CASE WHEN m.bootstrap_admin_id IS NULL THEN m.id ELSE a.user_handle END AS id,
    COALESCE(m.display_name,'FinOpsDeck') AS displayName FROM workspace_members m
    LEFT JOIN passkey_accounts a ON a.admin_id=m.bootstrap_admin_id
    WHERE m.id=? AND m.status='active' AND ${personalAccount} AND (m.bootstrap_admin_id IS NULL OR a.user_handle IS NOT NULL)`)
    .bind(memberId).first<{id:string; displayName:string}>();
}

export async function memberHasPasskeyCapacity(db: D1Database, memberId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 FROM workspace_members m WHERE m.id=? AND m.status='active'
    AND ${personalAccount} AND ${hasCapacity(storage(memberId))}`).bind(memberId).first();
  return row !== null;
}

export async function saveMemberPasskeyChallenge(db: D1Database, context: MemberPasskeyContext, pending: Challenge): Promise<boolean> {
  const store = storage(context.memberId);
  const ownedKey = `SELECT public_key FROM ${store.keys} WHERE id=?8 AND ${store.account}=${store.memberAccount} AND origin=?3`;
  const row = await db.prepare(`INSERT INTO workspace_member_passkey_challenges
    (session_hash,member_id,origin,purpose,action,challenge,label,credential_id,expires_at,authorizing_public_key)
    SELECT ?2,m.id,?3,?4,?5,?6,?7,?8,${nowMs}+300000,CASE WHEN ?4='register' THEN (${ownedKey}) END ${activeSession(store)}
    AND (?8 IS NULL OR EXISTS (${ownedKey}))
    AND (?9 IS NULL OR ?9=(${ownedKey}))
    ON CONFLICT(session_hash,purpose) DO UPDATE SET member_id=excluded.member_id,origin=excluded.origin,
      action=excluded.action,challenge=excluded.challenge,label=excluded.label,
      credential_id=excluded.credential_id,expires_at=excluded.expires_at,authorizing_public_key=excluded.authorizing_public_key
    RETURNING session_hash`)
    .bind(context.memberId,context.sessionHash,context.origin,pending.purpose,pending.action,
      pending.challenge,pending.label,pending.credentialId,pending.authorizingPublicKey??null).first();
  return row !== null;
}

export function consumeMemberPasskeyChallenge(db: D1Database, context: MemberPasskeyContext, purpose: Purpose): Promise<PendingOperation | null> {
  return db.prepare(`DELETE FROM workspace_member_passkey_challenges
    WHERE member_id=?1 AND session_hash=?2 AND origin=?3 AND purpose=?4 AND expires_at>${nowMs}
    AND EXISTS (SELECT 1 ${activeSession(storage(context.memberId))})
    RETURNING action,challenge,label,credential_id AS credentialId,authorizing_public_key AS authorizingPublicKey`)
    .bind(context.memberId,context.sessionHash,context.origin,purpose).first<PendingOperation>();
}

function claimPasskeyChange(db: D1Database, context: MemberPasskeyContext, action: 'passkey.added' | 'passkey.removed',
  eventId: string, authorizingCredentialId: string, credentialId: string, authorizingPublicKey?: string) {
  const store = storage(context.memberId);
  const ownKeys = `FROM ${store.keys} WHERE ${store.account}=${store.memberAccount} AND origin=?3`;
  const eligible = action === 'passkey.added'
    ? `NOT EXISTS (SELECT 1 FROM passkeys WHERE id=?6)
       AND NOT EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?6)
       AND ${hasCapacity(store)}`
    : `EXISTS (SELECT 1 ${ownKeys} AND id=?6) AND EXISTS (SELECT 1 ${ownKeys} AND id<>?6)`;
  return db.prepare(`INSERT INTO workspace_passkey_audit_events(id,actor_id,action,target_id,target_name,outcome,created_at)
    SELECT ?5,m.id,?7,m.id,m.display_name,'success',${nowMs} ${activeSession(store)}
    AND EXISTS (SELECT 1 ${ownKeys} AND id=?4 AND (public_key=?8 OR (?8 IS NULL AND m.bootstrap_admin_id IS NULL)))
    AND ${eligible} RETURNING id`)
    .bind(context.memberId,context.sessionHash,context.origin,authorizingCredentialId,eventId,credentialId,action,authorizingPublicKey??null);
}

export async function addMemberPasskey(db: D1Database, context: MemberPasskeyContext, label: string,
  authorizingCredentialId: string, credential: Credential, authorizingPublicKey?: string): Promise<boolean> {
  const eventId = crypto.randomUUID();
  const store = storage(context.memberId);
  const [claim] = await db.batch([
    claimPasskeyChange(db,context,'passkey.added',eventId,authorizingCredentialId,credential.id,authorizingPublicKey),
    db.prepare(`INSERT INTO ${store.keys}(id,${store.account},origin,public_key,sign_count,label,created_at)
      SELECT ?,${store.memberAccount},?,?,?,?,e.created_at FROM workspace_passkey_audit_events e
      JOIN workspace_members m ON m.id=e.target_id WHERE e.id=?`)
      .bind(credential.id,context.origin,credential.publicKey,credential.counter,label,eventId)
  ]);
  return claim.results.length === 1;
}

export async function removeMemberPasskey(db: D1Database, context: MemberPasskeyContext, id: string,
  authorizingCredentialId: string, authorizingPublicKey?: string): Promise<boolean> {
  const eventId = crypto.randomUUID();
  const store = storage(context.memberId);
  const [claim] = await db.batch([
    claimPasskeyChange(db,context,'passkey.removed',eventId,authorizingCredentialId,id,authorizingPublicKey),
    db.prepare(`DELETE FROM ${store.keys} WHERE id=? AND ${store.account}=(
      SELECT ${store.memberAccount} FROM workspace_passkey_audit_events e JOIN workspace_members m ON m.id=e.target_id WHERE e.id=?)`)
      .bind(id,eventId)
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
