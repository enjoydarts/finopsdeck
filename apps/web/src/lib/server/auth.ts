import type { Cookies } from '@sveltejs/kit';
import { createToken, digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import type { Locale } from '$lib/i18n';

export const sessionCookie = 'finopsdeck_session';
export const localeCookie = 'finopsdeck_locale';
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

export function findAdmin(db: D1Database): Promise<Admin | null> {
  return db.prepare(`SELECT access_hash AS accessHash, canonical_origin AS canonicalOrigin, locale,
    time_zone AS timeZone, display_currency AS displayCurrency FROM admin WHERE id = 1`).first<Admin>();
}

export async function hasSession(db: D1Database, token: unknown): Promise<boolean> {
  if (!isToken(token)) return false;
  const session = await db.prepare(
    'SELECT 1 AS valid FROM sessions WHERE token_hash = ? AND expires_at > ?'
  ).bind(await digestToken(token), Date.now()).first();
  return Boolean(session);
}

export async function startSession(db: D1Database, cookies: Cookies, secure: boolean): Promise<void> {
  const token = createToken();
  await db.prepare('INSERT INTO sessions VALUES (?, 1, ?)')
    .bind(await digestToken(token), Date.now() + sessionSeconds * 1000).run();
  cookies.set(sessionCookie, token, { path: '/', httpOnly: true, secure, sameSite: 'lax', maxAge: sessionSeconds });
}

export async function deleteSession(db: D1Database, cookies: Cookies, secure: boolean): Promise<void> {
  const token = cookies.get(sessionCookie);
  if (isToken(token)) {
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await digestToken(token)).run();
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
