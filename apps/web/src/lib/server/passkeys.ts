import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON
} from '@simplewebauthn/server';
import { decodeAttestationObject, decodeClientDataJSON, isoBase64URL } from '@simplewebauthn/server/helpers';
import { createToken, digestToken, isToken, sameToken } from '../../../../../packages/core/src/security.ts';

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
    WHERE p.origin=?1 AND m.role='owner' AND m.status='active' AND (?2 IS NULL OR m.id=?2)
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

export async function beginRegistration(db: D1Database, origin: string, session: unknown, password: unknown, accessHash: string, name: unknown) {
  if (!isToken(session) || !await sameToken(password, accessHash) || typeof name !== 'string') return null;
  const label = name.trim();
  if (!label || label.length > 80) return null;
  const credentials = await listPasskeys(db, origin);
  if (credentials.length >= maxPasskeys) return null;
  await db.prepare('INSERT INTO passkey_accounts (admin_id, user_handle) VALUES (1, ?) ON CONFLICT(admin_id) DO NOTHING')
    .bind(createToken()).run();
  const handle = await db.prepare('SELECT user_handle FROM passkey_accounts WHERE admin_id = 1').first<string>('user_handle');
  if (!handle) return null;
  const options = await passkeyRegistrationOptions(origin, { id: handle, displayName: 'FinOpsDeck' }, credentials);
  await issueChallenge(db, 'register', session, origin, options.challenge, label);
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

export async function finishRegistration(db: D1Database, origin: string, session: unknown, value: unknown): Promise<boolean> {
  if (!isToken(session)) return false;
  const pending = await consumeChallenge(db, 'register', session, origin);
  if (!pending?.label) return false;
  const credential = await verifyPasskeyRegistration(origin,pending.challenge,value);
  if (!credential) return false;
  const eventId = crypto.randomUUID();
  const now = Date.now();
  const [saved] = await db.batch([
    bootstrapPasskeyClaim(db,eventId,'passkey.added',await digestToken(session),origin,credential.id,now),
    db.prepare(`INSERT INTO passkeys (id,admin_id,origin,public_key,sign_count,label,created_at)
      SELECT ?2,1,?3,?4,?5,?6,?7 FROM workspace_passkey_audit_events WHERE id=?1`)
      .bind(eventId,credential.id,origin,credential.publicKey,credential.counter,pending.label,now)
  ]);
  return saved.meta.changes === 1;
}

function bootstrapPasskeyClaim(db: D1Database, eventId: string, action: 'passkey.added' | 'passkey.removed',
  sessionHash: string, origin: string, credentialId: string, now: number) {
  const eligible = action === 'passkey.added'
    ? `NOT EXISTS (SELECT 1 FROM passkeys WHERE id=?6)
       AND NOT EXISTS (SELECT 1 FROM workspace_member_passkeys WHERE id=?6)
       AND (SELECT count(*) FROM passkeys WHERE admin_id=1 AND origin=?5)<${maxPasskeys}`
    : 'EXISTS (SELECT 1 FROM passkeys WHERE id=?6 AND origin=?5 AND admin_id=1)';
  return db.prepare(`INSERT INTO workspace_passkey_audit_events(id,actor_id,action,target_id,outcome,created_at,target_name)
    SELECT ?1,m.id,?2,m.id,'success',?3,m.display_name
    FROM sessions s JOIN workspace_members m ON m.bootstrap_admin_id=s.admin_id JOIN admin a ON a.id=s.admin_id
    WHERE s.token_hash=?4 AND s.expires_at>CAST(unixepoch('subsec') * 1000 AS INTEGER)
      AND m.role='owner' AND m.status='active'
      AND a.canonical_origin=?5 AND ${eligible}`).bind(eventId,action,now,sessionHash,origin,credentialId);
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
  if (!isBase64url(authenticatorData) || !isBase64url(clientDataJSON) || !isBase64url(signature) || !isToken(userHandle)) return null;
  const stored = await db.prepare(`
    SELECT p.public_key AS publicKey,p.sign_count AS counter,m.id AS memberId,1 AS bootstrap
    FROM passkeys p JOIN passkey_accounts a ON a.admin_id=p.admin_id
    JOIN workspace_members m ON m.bootstrap_admin_id=p.admin_id
    WHERE p.id=?1 AND p.origin=?2 AND a.user_handle=?3 AND m.role='owner' AND m.status='active'
    UNION ALL
    SELECT p.public_key,p.sign_count,m.id,0
    FROM workspace_member_passkeys p JOIN workspace_members m ON m.id=p.member_id
    WHERE p.id=?1 AND p.origin=?2 AND p.member_id=?3 AND m.status='active'
    LIMIT 1`).bind(value.id,origin,userHandle)
    .first<{ publicKey: string; counter: number; memberId: string; bootstrap: number }>();
  if (!stored || (memberId !== undefined && stored.memberId !== memberId)) return null;
  const response: AuthenticationResponseJSON = {
    ...value, response: { authenticatorData, clientDataJSON, signature, userHandle }, clientExtensionResults: {}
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
  db: D1Database, origin: string, id: unknown, password: unknown, accessHash: string, session: unknown
) {
  if (!isToken(session) || !isBase64url(id) || !await sameToken(password, accessHash)) return false;
  const eventId = crypto.randomUUID();
  const [removed] = await db.batch([
    bootstrapPasskeyClaim(db,eventId,'passkey.removed',await digestToken(session),origin,id,Date.now()),
    db.prepare(`DELETE FROM passkeys WHERE id=?2 AND origin=?3 AND admin_id=1
      AND EXISTS (SELECT 1 FROM workspace_passkey_audit_events WHERE id=?1)`).bind(eventId,id,origin)
  ]);
  return removed.meta.changes === 1;
}
