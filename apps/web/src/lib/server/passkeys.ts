import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON
} from '@simplewebauthn/server';
import { decodeAttestationObject, decodeClientDataJSON, isoBase64URL } from '@simplewebauthn/server/helpers';
import { createToken, digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import { bootstrapMemberId, findInstallationAuthority, readInstallationAccessKey, type InstallationAuthority } from './auth.ts';
import { listMemberPasskeys } from './member-passkey-store.ts';

export const ceremonySeconds = 300;
const maxPasskeys = 20;
const algorithms = [-7, -257];

export interface PasskeySummary {
  id: string;
  label: string;
  createdAt: number;
}

export interface VerifiedPasskey {
  memberId: string;
  credentialId: string;
  origin: string;
  publicKey: string;
}

export async function listPasskeys(db: D1Database, origin: string): Promise<PasskeySummary[]> {
  return (await db.prepare(`SELECT id, label, created_at AS createdAt FROM passkeys
    WHERE admin_id = 1 AND origin = ? ORDER BY created_at DESC, id`).bind(origin).all<PasskeySummary>()).results;
}

export async function hasPasskey(db: D1Database, origin: string, memberId: string | null = null): Promise<boolean> {
  return Boolean(await db.prepare(`
    SELECT 1 FROM passkeys p JOIN workspace_members m ON m.bootstrap_admin_id=p.admin_id
    WHERE p.origin=?1 AND m.status='active' AND (?2 IS NULL OR m.id=?2)
    UNION ALL
    SELECT 1 FROM workspace_member_passkeys p JOIN workspace_members m ON m.id=p.member_id
    WHERE p.origin=?1 AND m.status='active' AND (?2 IS NULL OR m.id=?2)
    LIMIT 1`).bind(origin,memberId).first());
}

type Flow = 'register' | 'login';

async function issueChallenge(db: D1Database, flow: Flow, binding: string, origin: string, challenge: string, label: string | null) {
  const now = Date.now();
  await db.batch([
    db.prepare(`DELETE FROM passkey_challenges WHERE rowid IN (
      SELECT rowid FROM passkey_challenges WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(now),
    db.prepare(`INSERT INTO passkey_challenges (flow, binding_hash, origin, challenge, label, expires_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(flow, binding_hash) DO UPDATE SET origin = excluded.origin, challenge = excluded.challenge,
        label = excluded.label, expires_at = excluded.expires_at`)
      .bind(flow, await digestToken(binding), origin, challenge, label, now + ceremonySeconds * 1000)
  ]);
}

async function consumeChallenge(db: D1Database, flow: Flow, binding: unknown, origin: string) {
  if (!isToken(binding)) return null;
  return db.prepare(`DELETE FROM passkey_challenges WHERE flow = ? AND binding_hash = ? AND origin = ? AND expires_at > ?
    RETURNING challenge, label`).bind(flow, await digestToken(binding), origin, Date.now()).first<{ challenge: string; label: string | null }>();
}

function installationRegistrationBinding(session: string, authority: InstallationAuthority) {
  return digestToken(`installation-passkey:${session}:${authority.generation}`);
}

export async function beginRegistration(db: D1Database, origin: string, session: unknown, password: unknown, memberId: string, name: unknown) {
  if (!isToken(session) || typeof name !== 'string') return null;
  const label = name.trim();
  if (!label || label.length > 80) return null;
  const authority = await readInstallationAccessKey(db,password,memberId);
  if (!authority) return null;
  const bootstrap = memberId===bootstrapMemberId;
  const credentials = bootstrap ? await listPasskeys(db,origin) : await listMemberPasskeys(db,memberId,origin);
  if (credentials.length >= maxPasskeys) return null;
  let handle = memberId;
  if (bootstrap) {
    await db.prepare('INSERT INTO passkey_accounts (admin_id,user_handle) VALUES (1,?) ON CONFLICT(admin_id) DO NOTHING')
      .bind(createToken()).run();
    const legacy = await db.prepare('SELECT user_handle FROM passkey_accounts WHERE admin_id=1').first<string>('user_handle');
    if (!legacy) return null;
    handle = legacy;
  }
  const options = await passkeyRegistrationOptions(origin,{id:handle,displayName:'FinOpsDeck'},credentials);
  await issueChallenge(db,'register',await installationRegistrationBinding(session,authority),origin,options.challenge,label);
  return options;
}

export function passkeyRegistrationOptions(origin: string, member: { id: string; displayName: string },
  credentials: { id: string }[] = []) {
  return generateRegistrationOptions({
    rpID: new URL(origin).hostname, rpName: 'FinOpsDeck', userName: member.displayName, userID: isoBase64URL.toBuffer(member.id),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: credentials.map(({ id }) => ({ id })), attestationType: 'none', supportedAlgorithmIDs: algorithms,
    timeout: ceremonySeconds * 1000
  });
}

function isBase64url(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
}

function basicCredential(value: unknown): value is { type: 'public-key'; id: string; rawId: string; response: Record<string, unknown> } {
  if (typeof value !== 'object' || !value) return false;
  return 'type' in value && value.type === 'public-key' && 'id' in value && isBase64url(value.id) && value.id.length <= 1400 &&
    'rawId' in value && value.rawId === value.id && 'response' in value && typeof value.response === 'object' && value.response !== null;
}

function isSameOriginClient(clientDataJSON: string): boolean {
  const data = decodeClientDataJSON(clientDataJSON);
  return (data.crossOrigin === undefined || data.crossOrigin === false) && data.topOrigin === undefined;
}

export async function finishRegistration(db: D1Database, origin: string, session: unknown, value: unknown, memberId: string): Promise<boolean> {
  if (!isToken(session)) return false;
  const authority = await findInstallationAuthority(db);
  if (authority?.ownerId!==memberId) return false;
  const pending = await consumeChallenge(db,'register',await installationRegistrationBinding(session,authority),origin);
  if (!pending?.label) return false;
  const credential = await verifyPasskeyRegistration(origin,pending.challenge,value);
  if (!credential) return false;
  const eventId = crypto.randomUUID();
  const insert = memberId===bootstrapMemberId
    ? `INSERT INTO passkeys(id,admin_id,origin,public_key,sign_count,label,created_at) SELECT ?2,1,?3,?4,?5,?6,created_at`
    : `INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,label,created_at) SELECT ?2,target_id,?3,?4,?5,?6,created_at`;
  const [saved] = await db.batch([
    installationPasskeyClaim(db,eventId,'passkey.added',await digestToken(session),origin,credential.id,authority),
    db.prepare(`${insert} FROM workspace_passkey_audit_events WHERE id=?1`)
      .bind(eventId,credential.id,origin,credential.publicKey,credential.counter,pending.label)
  ]);
  return saved.meta.changes === 1;
}

function installationPasskeyClaim(db: D1Database, eventId: string, action: 'passkey.added' | 'passkey.removed',
  sessionHash: string, origin: string, credentialId: string, authority: InstallationAuthority) {
  const bootstrap = authority.ownerId===bootstrapMemberId;
  const keys = bootstrap ? 'FROM passkeys WHERE admin_id=1 AND origin=?5' : 'FROM workspace_member_passkeys WHERE member_id=m.id';
  const eligible = action === 'passkey.added'
    ? `NOT EXISTS (SELECT 1 FROM passkeys WHERE id=?6) AND NOT EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?6)
      AND (SELECT count(*) ${keys})<${maxPasskeys}`
    : `EXISTS (SELECT 1 ${keys} AND id=?6 AND origin=?5)
      ${bootstrap ? '' : `AND EXISTS (SELECT 1 ${keys} AND id<>?6 AND origin=?5)`}`;
  const now = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
  return db.prepare(`INSERT INTO workspace_passkey_audit_events(id,actor_id,action,target_id,outcome,created_at,target_name)
    SELECT ?1,m.id,?2,m.id,'success',${now},m.display_name
    FROM workspace_installation_authority a JOIN workspace_members m ON m.id=a.owner_id
    JOIN outbound_oauth_owner_sessions s ON s.owner_id=m.id
    WHERE a.id=1 AND a.owner_id=?3 AND s.token_hash=?4 AND s.expires_at>${now}
      AND s.origin=?5 AND a.generation=?7 AND a.access_hash=?8 AND ${eligible}`)
    .bind(eventId,action,authority.ownerId,sessionHash,origin,credentialId,authority.generation,authority.accessHash);
}

export async function verifyPasskeyRegistration(origin: string, challenge: string, value: unknown) {
  if (!basicCredential(value)) return null;
  const { attestationObject, clientDataJSON } = value.response;
  if (!isBase64url(attestationObject) || !isBase64url(clientDataJSON)) return null;
  const response: RegistrationResponseJSON = { ...value, response: { attestationObject, clientDataJSON }, clientExtensionResults: {} };
  try {
    if (!isSameOriginClient(clientDataJSON) || decodeAttestationObject(isoBase64URL.toBuffer(attestationObject)).get('fmt') !== 'none') return null;
    const result = await verifyRegistrationResponse({
      response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: new URL(origin).hostname,
      requireUserVerification: true, requireUserPresence: true, supportedAlgorithmIDs: algorithms
    });
    if (!result.verified || result.registrationInfo.credential.id !== value.id) return null;
    const { id, publicKey, counter } = result.registrationInfo.credential;
    return { id, publicKey: isoBase64URL.fromBuffer(publicKey), counter };
  } catch {
    return null;
  }
}

export async function beginPasskeyLogin(db: D1Database, origin: string) {
  const binding = createToken();
  const options = await passkeyAuthenticationOptions(origin);
  await issueChallenge(db, 'login', binding, origin, options.challenge, null);
  return { options, binding };
}

export function passkeyAuthenticationOptions(origin: string) {
  return generateAuthenticationOptions({
    rpID: new URL(origin).hostname, userVerification: 'required', timeout: ceremonySeconds * 1000
  });
}

export async function finishPasskeyLogin(db: D1Database, origin: string, binding: unknown, value: unknown): Promise<VerifiedPasskey | null> {
  const pending = await consumeChallenge(db, 'login', binding, origin);
  return pending ? verifyPasskeyAssertion(db,origin,pending.challenge,value) : null;
}

export async function verifyPasskeyAssertion(
  db: D1Database, origin: string, challenge: string, value: unknown, memberId?: string
): Promise<VerifiedPasskey | null> {
  if (!basicCredential(value)) return null;
  const { authenticatorData, clientDataJSON, signature, userHandle } = value.response;
  const handle = isToken(userHandle) ? userHandle : null;
  if (!isBase64url(authenticatorData) || !isBase64url(clientDataJSON) || !isBase64url(signature) ||
      (handle===null && (userHandle!=null || memberId===undefined))) return null;
  // WebAuthn permits an absent user handle when the signed-in account has already been identified.
  const stored = await db.prepare(`
    SELECT p.public_key AS publicKey,p.sign_count AS counter,m.id AS memberId,1 AS bootstrap
    FROM passkeys p JOIN passkey_accounts a ON a.admin_id=p.admin_id
    JOIN workspace_members m ON m.bootstrap_admin_id=p.admin_id
    WHERE p.id=?1 AND p.origin=?2 AND (?3 IS NULL OR a.user_handle=?3) AND (?4 IS NULL OR m.id=?4) AND m.status='active'
    UNION ALL
    SELECT p.public_key,p.sign_count,m.id,0
    FROM workspace_member_passkeys p JOIN workspace_members m ON m.id=p.member_id
    WHERE p.id=?1 AND p.origin=?2 AND (?3 IS NULL OR p.member_id=?3) AND (?4 IS NULL OR m.id=?4) AND m.status='active'
    LIMIT 1`).bind(value.id,origin,handle,memberId??null)
    .first<{ publicKey: string; counter: number; memberId: string; bootstrap: number }>();
  if (!stored) return null;
  const response: AuthenticationResponseJSON = {
    ...value, response: { authenticatorData, clientDataJSON, signature, ...(handle ? {userHandle:handle} : {}) }, clientExtensionResults: {}
  };
  let counter;
  try {
    if (!isSameOriginClient(clientDataJSON)) return null;
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: new URL(origin).hostname,
      requireUserVerification: true, credential: { id: value.id, publicKey: isoBase64URL.toBuffer(stored.publicKey), counter: stored.counter }
    });
    if (!result.verified) return null;
    counter = result.authenticationInfo.newCounter;
  } catch {
    return null;
  }
  const table = stored.bootstrap ? 'passkeys' : 'workspace_member_passkeys';
  const updated = await db.prepare(`UPDATE ${table} SET sign_count=? WHERE id=? AND origin=? AND sign_count=? AND public_key=? RETURNING id`)
    .bind(counter,value.id,origin,stored.counter,stored.publicKey).first();
  return updated ? {memberId:stored.memberId,credentialId:value.id,origin,publicKey:stored.publicKey} : null;
}

export async function removePasskey(
  db: D1Database, origin: string, id: unknown, password: unknown, memberId: string, session: unknown
) {
  if (!isToken(session) || !isBase64url(id)) return false;
  const authority = await readInstallationAccessKey(db,password,memberId);
  if (!authority) return false;
  const eventId = crypto.randomUUID();
  const target = memberId===bootstrapMemberId ? 'DELETE FROM passkeys WHERE admin_id=1' :
    'DELETE FROM workspace_member_passkeys WHERE member_id=(SELECT target_id FROM workspace_passkey_audit_events WHERE id=?1)';
  const [removed] = await db.batch([
    installationPasskeyClaim(db,eventId,'passkey.removed',await digestToken(session),origin,id,authority),
    db.prepare(`${target} AND id=?2 AND origin=?3
      AND EXISTS (SELECT 1 FROM workspace_passkey_audit_events WHERE id=?1)`).bind(eventId,id,origin)
  ]);
  return removed.meta.changes === 1;
}
