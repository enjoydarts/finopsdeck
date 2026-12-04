import type { Cookies } from '@sveltejs/kit';
import { createToken, digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import type { Locale } from '$lib/i18n';
import type { ThemePreference } from './theme.ts';
import type { WorkspaceRole } from './workspace-permissions.ts';

export const sessionCookie = 'finopsdeck_session';
export const localeCookie = 'finopsdeck_locale';
export const bootstrapMemberId = 'bootstrap-owner';
const sessionSeconds = 7 * 24 * 60 * 60;
const attemptWindowSeconds = 15 * 60;
const maxAttempts = 8;

export interface Admin {
  accessHash: string;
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

const activeBootstrap = "m.id=?1 AND m.role='owner' AND m.status='active'";

export function findAdmin(db: D1Database): Promise<Admin | null> {
  return db.prepare(`SELECT access_hash AS accessHash, canonical_origin AS canonicalOrigin, locale,
    time_zone AS timeZone, display_currency AS displayCurrency FROM admin WHERE id = 1`).first<Admin>();
}

export async function findWorkspaceSession(db: D1Database, token: unknown): Promise<WorkspaceSession | null> {
  if (!isToken(token)) return null;
  return db.prepare(`SELECT m.id,m.role,m.locale,m.time_zone AS timeZone,m.display_currency AS displayCurrency,m.theme
    FROM sessions s JOIN workspace_members m ON m.bootstrap_admin_id=s.admin_id
    WHERE ${activeBootstrap} AND s.token_hash=?2 AND s.expires_at>?3
    UNION ALL
    SELECT m.id,m.role,m.locale,m.time_zone,m.display_currency,m.theme
    FROM workspace_member_sessions s JOIN workspace_members m ON m.id=s.member_id
    WHERE m.bootstrap_admin_id IS NULL AND m.status='active' AND s.token_hash=?2 AND s.expires_at>?3
    LIMIT 1`).bind(bootstrapMemberId,await digestToken(token),Date.now()).first<WorkspaceSession>();
}

export async function hasBootstrapOwner(db: D1Database): Promise<boolean> {
  return Boolean(await db.prepare(`SELECT 1 FROM workspace_members m WHERE ${activeBootstrap}`).bind(bootstrapMemberId).first());
}

export async function newWorkspaceSession() {
  const token = createToken();
  return { token, hash: await digestToken(token), expiresAt: Date.now() + sessionSeconds * 1000 };
}

export function persistSession(cookies: Cookies, token: string, secure: boolean): void {
  cookies.set(sessionCookie, token, { path: '/', httpOnly: true, secure, sameSite: 'lax', maxAge: sessionSeconds });
}

export async function startSession(db: D1Database, cookies: Cookies, secure: boolean): Promise<boolean> {
  const session = await newWorkspaceSession();
  const {meta}=await db.prepare(`INSERT INTO sessions (token_hash,admin_id,expires_at)
    SELECT ?2,m.bootstrap_admin_id,?3 FROM workspace_members m WHERE ${activeBootstrap}`)
    .bind(bootstrapMemberId,session.hash,session.expiresAt).run();
  if (meta.changes!==1) return false;
  persistSession(cookies,session.token,secure);
  return true;
}

export async function startPasskeySession(db: D1Database, cookies: Cookies, secure: boolean, memberId: string): Promise<boolean> {
  if (memberId === bootstrapMemberId) return startSession(db,cookies,secure);
  const session = await newWorkspaceSession();
  const saved = await db.prepare(`INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at)
    SELECT ?,id,? FROM workspace_members WHERE id=? AND bootstrap_admin_id IS NULL AND status='active'
    RETURNING member_id`).bind(session.hash,session.expiresAt,memberId).first();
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
