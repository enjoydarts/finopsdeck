import type { Cookies } from '@sveltejs/kit';
import { createToken, digestToken, isToken, sameToken } from '../../../../../packages/core/src/security.ts';
import type { Locale } from '$lib/i18n';
import type { VerifiedPasskey } from './passkeys.ts';
import type { ThemePreference } from './theme.ts';
import type { WorkspaceRole } from './workspace-permissions.ts';

export const sessionCookie = 'finopsdeck_session';
export const localeCookie = 'finopsdeck_locale';
export const bootstrapMemberId = 'bootstrap-owner';
const sessionSeconds = 7 * 24 * 60 * 60;
const attemptWindowSeconds = 15 * 60;
const maxAttempts = 8;

export interface Admin {
  canonicalOrigin: string;
  locale: Locale;
  timeZone: string;
  displayCurrency: string;
}

export interface WorkspaceSession {
  id: string;
  role: WorkspaceRole;
  locale: Locale;
  timeZone: string;
  displayCurrency: string;
  theme: ThemePreference | null;
}

export interface InstallationAuthority {
  ownerId: string;
  accessHash: string;
  generation: number;
}

export function findInstallationAuthority(db: D1Database): Promise<InstallationAuthority | null> {
  return db.prepare(`SELECT a.owner_id AS ownerId,a.access_hash AS accessHash,a.generation
    FROM workspace_installation_authority a JOIN workspace_members m ON m.id=a.owner_id
    WHERE a.id=1 AND m.role='owner' AND m.status='active'`).first<InstallationAuthority>();
}

export async function readInstallationAccessKey(db: D1Database, key: unknown, memberId?: string) {
  if (!isToken(key)) return null;
  const authority = await findInstallationAuthority(db);
  if (!authority || (memberId !== undefined && authority.ownerId !== memberId) || !await sameToken(key,authority.accessHash)) return null;
  return authority;
}

export function findAdmin(db: D1Database): Promise<Admin | null> {
  return db.prepare(`SELECT canonical_origin AS canonicalOrigin, locale,
    time_zone AS timeZone, display_currency AS displayCurrency FROM admin WHERE id = 1`).first<Admin>();
}

export const workspaceSessionQuery = `SELECT m.id,m.role,m.locale,m.time_zone AS timeZone,m.display_currency AS displayCurrency,m.theme
    FROM sessions s JOIN workspace_members m ON m.bootstrap_admin_id=s.admin_id
    WHERE m.status='active' AND s.token_hash=?1 AND s.expires_at>?2
    UNION ALL
    SELECT m.id,m.role,m.locale,m.time_zone,m.display_currency,m.theme
    FROM workspace_member_sessions s JOIN workspace_members m ON m.id=s.member_id
    WHERE m.bootstrap_admin_id IS NULL AND m.status='active' AND s.token_hash=?1 AND s.expires_at>?2
    LIMIT 1`;

export function workspaceSessionLookup(db: D1Database, hash: string) {
  return db.prepare(workspaceSessionQuery).bind(hash,Date.now());
}

export async function findWorkspaceSession(db: D1Database, token: unknown): Promise<WorkspaceSession | null> {
  if (!isToken(token)) return null;
  return workspaceSessionLookup(db,await digestToken(token)).first<WorkspaceSession>();
}

export async function newWorkspaceSession() {
  const token = createToken();
  return { token, hash: await digestToken(token), expiresAt: Date.now() + sessionSeconds * 1000 };
}

export function persistSession(cookies: Cookies, token: string, secure: boolean): void {
  cookies.set(sessionCookie, token, { path: '/', httpOnly: true, secure, sameSite: 'lax', maxAge: sessionSeconds });
}

export async function startAccessKeySession(db: D1Database, cookies: Cookies, secure: boolean, authority: InstallationAuthority): Promise<boolean> {
  const session = await newWorkspaceSession();
  const storage = authority.ownerId===bootstrapMemberId
    ? 'INSERT INTO sessions (token_hash,admin_id,expires_at,installation_generation) SELECT ?1,m.bootstrap_admin_id,?2,a.generation'
    : 'INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at) SELECT ?1,m.id,?2';
  // An access key checked before a transfer cannot issue a session after the transfer commits.
  const saved = await db.prepare(`${storage}
    FROM workspace_installation_authority a JOIN workspace_members m ON m.id=a.owner_id
    WHERE a.id=1 AND a.owner_id=?3 AND a.access_hash=?4 AND a.generation=?5
      AND m.status='active' AND m.role='owner' RETURNING token_hash`)
    .bind(session.hash,session.expiresAt,authority.ownerId,authority.accessHash,authority.generation).first();
  if (!saved) return false;
  persistSession(cookies,session.token,secure);
  return true;
}

export async function startPasskeySession(db: D1Database, cookies: Cookies, secure: boolean, proof: VerifiedPasskey): Promise<boolean> {
  const session = await newWorkspaceSession();
  const sql = proof.memberId === bootstrapMemberId
    ? `INSERT INTO sessions (token_hash,admin_id,expires_at,installation_generation)
      SELECT ?1,m.bootstrap_admin_id,?2,a.generation FROM workspace_members m JOIN passkeys p ON p.admin_id=m.bootstrap_admin_id
      CROSS JOIN workspace_installation_authority a
      WHERE m.id=?3 AND m.status='active' AND p.origin=?4 AND p.id=?5 AND p.public_key=?6
      AND a.id=1 AND EXISTS (SELECT 1 FROM admin WHERE id=1 AND canonical_origin=?4) RETURNING token_hash`
    : `INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at)
      SELECT ?1,m.id,?2 FROM workspace_members m JOIN workspace_member_passkeys p ON p.member_id=m.id
      WHERE m.id=?3 AND m.status='active' AND p.origin=?4 AND p.id=?5 AND p.public_key=?6
      AND EXISTS (SELECT 1 FROM admin WHERE id=1 AND canonical_origin=?4) RETURNING token_hash`;
  const saved = await db.prepare(sql)
    .bind(session.hash,session.expiresAt,proof.memberId,proof.origin,proof.credentialId,proof.publicKey).first();
  if (!saved) return false;
  persistSession(cookies,session.token,secure);
  return true;
}

export async function deleteSession(db: D1Database, cookies: Cookies, secure: boolean): Promise<void> {
  const token = cookies.get(sessionCookie);
  if (isToken(token)) {
    const hash=await digestToken(token);
    await db.batch([
      db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(hash),
      db.prepare('DELETE FROM workspace_member_sessions WHERE token_hash=?').bind(hash)
    ]);
  }
  cookies.delete(sessionCookie, { path: '/', secure });
}

export function persistLocale(cookies: Cookies, locale: Locale, secure: boolean): void {
  cookies.set(localeCookie, locale, { path: '/', httpOnly: true, secure, sameSite: 'lax', maxAge: 31_536_000 });
}

export async function canAttemptLogin(db: D1Database, clientAddress: string): Promise<boolean> {
  const windowStart = Math.floor(Date.now() / 1000 / attemptWindowSeconds) * attemptWindowSeconds;
  const key = await digestToken(`login:${clientAddress}`);
  const result = await db.prepare(`
    INSERT INTO login_attempts (key, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start,
      attempts = CASE WHEN login_attempts.window_start = excluded.window_start
        THEN min(login_attempts.attempts + 1, ?) ELSE 1 END
    RETURNING attempts
  `).bind(key, windowStart, maxAttempts + 1).first<{ attempts: number }>();
  return Boolean(result && result.attempts <= maxAttempts);
}

export async function hasReadToken(db: D1Database, request: Request): Promise<boolean> {
  const authorization = request.headers.get('authorization');
  const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!isToken(token)) return false;
  const result = await db.prepare(
    "SELECT 1 FROM access_tokens WHERE token_hash = ? AND scope = 'read' AND expires_at > ?"
  ).bind(await digestToken(token), Date.now()).first();
  return Boolean(result);
}
