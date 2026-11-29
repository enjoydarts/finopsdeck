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

export async function listPasskeys(db: D1Database, origin: string): Promise<PasskeySummary[]> {
  return (await db.prepare(`SELECT id, label, created_at AS createdAt FROM passkeys
    WHERE admin_id = 1 AND origin = ? ORDER BY created_at DESC, id`).bind(origin).all<PasskeySummary>()).results;
}

export async function hasPasskey(db: D1Database, origin: string): Promise<boolean> {
  return Boolean(await db.prepare('SELECT 1 FROM passkeys WHERE admin_id = 1 AND origin = ? LIMIT 1').bind(origin).first());
}

type Flow = 'register' | 'login';

async function issueChallenge(db: D1Database, flow: Flow, binding: string, origin: string, challenge: string, label: string | null) {
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM passkey_challenges WHERE expires_at <= ?').bind(now),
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
  const options = await generateRegistrationOptions({
    rpID: new URL(origin).hostname, rpName: 'FinOpsDeck', userName: 'FinOpsDeck', userID: isoBase64URL.toBuffer(handle),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: credentials.map(({ id }) => ({ id })), attestationType: 'none', supportedAlgorithmIDs: algorithms,
    timeout: ceremonySeconds * 1000
  });
  await issueChallenge(db, 'register', session, origin, options.challenge, label);
  return options;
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
  const pending = await consumeChallenge(db, 'register', session, origin);
  if (!pending?.label || !basicCredential(value)) return false;
  const { attestationObject, clientDataJSON } = value.response;
  if (!isBase64url(attestationObject) || !isBase64url(clientDataJSON)) return false;
  const response: RegistrationResponseJSON = { ...value, response: { attestationObject, clientDataJSON }, clientExtensionResults: {} };
  let credential;
  try {
    if (!isSameOriginClient(clientDataJSON) || decodeAttestationObject(isoBase64URL.toBuffer(attestationObject)).get('fmt') !== 'none') return false;
    const result = await verifyRegistrationResponse({
      response, expectedChallenge: pending.challenge, expectedOrigin: origin, expectedRPID: new URL(origin).hostname,
      requireUserVerification: true, requireUserPresence: true, supportedAlgorithmIDs: algorithms
    });
    if (!result.verified || result.registrationInfo.credential.id !== value.id) return false;
    credential = result.registrationInfo.credential;
  } catch {
    return false;
  }
  const saved = await db.prepare(`INSERT INTO passkeys (id, admin_id, origin, public_key, sign_count, label, created_at)
    SELECT ?, 1, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM passkeys WHERE admin_id = 1 AND origin = ?) < ?
    ON CONFLICT(id) DO NOTHING`).bind(credential.id, origin, isoBase64URL.fromBuffer(credential.publicKey), credential.counter,
    pending.label, Date.now(), origin, maxPasskeys).run();
  return saved.meta.changes === 1;
}

export async function beginPasskeyLogin(db: D1Database, origin: string) {
  const binding = createToken();
  const options = await generateAuthenticationOptions({
    rpID: new URL(origin).hostname, userVerification: 'required', timeout: ceremonySeconds * 1000
  });
  await issueChallenge(db, 'login', binding, origin, options.challenge, null);
  return { options, binding };
}

export async function finishPasskeyLogin(db: D1Database, origin: string, binding: unknown, value: unknown): Promise<boolean> {
  const pending = await consumeChallenge(db, 'login', binding, origin);
  if (!pending || !basicCredential(value)) return false;
  const { authenticatorData, clientDataJSON, signature, userHandle } = value.response;
  if (!isBase64url(authenticatorData) || !isBase64url(clientDataJSON) || !isBase64url(signature) || !isToken(userHandle)) return false;
  const stored = await db.prepare(`SELECT p.public_key AS publicKey, p.sign_count AS counter FROM passkeys p
    JOIN passkey_accounts a ON a.admin_id = p.admin_id WHERE p.id = ? AND p.origin = ? AND a.admin_id = 1 AND a.user_handle = ?`)
    .bind(value.id, origin, userHandle).first<{ publicKey: string; counter: number }>();
  if (!stored) return false;
  const response: AuthenticationResponseJSON = {
    ...value, response: { authenticatorData, clientDataJSON, signature, userHandle }, clientExtensionResults: {}
  };
  let counter;
  try {
    if (!isSameOriginClient(clientDataJSON)) return false;
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: pending.challenge, expectedOrigin: origin, expectedRPID: new URL(origin).hostname,
      requireUserVerification: true, credential: { id: value.id, publicKey: isoBase64URL.toBuffer(stored.publicKey), counter: stored.counter }
    });
    if (!result.verified) return false;
    counter = result.authenticationInfo.newCounter;
  } catch {
    return false;
  }
  const updated = await db.prepare(`UPDATE passkeys SET sign_count = ? WHERE id = ? AND origin = ? AND sign_count = ? AND public_key = ?`)
    .bind(counter, value.id, origin, stored.counter, stored.publicKey).run();
  return updated.meta.changes === 1;
}

export async function removePasskey(db: D1Database, origin: string, id: unknown, password: unknown, accessHash: string) {
  if (!isBase64url(id) || !await sameToken(password, accessHash)) return false;
  const removed = await db.prepare('DELETE FROM passkeys WHERE id = ? AND origin = ? AND admin_id = 1').bind(id, origin).run();
  return removed.meta.changes === 1;
}
