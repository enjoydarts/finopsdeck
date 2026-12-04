import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canAttemptLogin, findAdmin, hasBootstrapOwner, startSession } from '$lib/server/auth';
import { beginPasskeyLogin, ceremonySeconds, finishPasskeyLogin, hasPasskey } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';

export const POST: RequestHandler = async ({ locals, cookies, request, url, getClientAddress }) => {
  const db = locals.env.DB;
  const admin = await findAdmin(db);
  if (!admin || url.origin !== admin.canonicalOrigin || request.headers.get('origin') !== admin.canonicalOrigin) return passkeyFailure(403);
  const body = await passkeyBody(request);
  const secure = url.protocol === 'https:';
  const cookie = secure ? '__Host-finopsdeck_passkey' : 'finopsdeck_passkey';
  if (body?.step === 'options') {
    if (!await canAttemptLogin(db, 'passkey:' + getClientAddress())) return passkeyFailure(429);
    if (!await hasBootstrapOwner(db)) return passkeyFailure(403);
    if (!await hasPasskey(db, admin.canonicalOrigin)) return passkeyFailure();
    const { options, binding } = await beginPasskeyLogin(db, admin.canonicalOrigin);
    cookies.set(cookie, binding, { path: '/', httpOnly: true, sameSite: 'strict', secure, maxAge: ceremonySeconds });
    return json(options);
  }
  if (body?.step !== 'verify') return passkeyFailure();
  const binding = cookies.get(cookie);
  cookies.delete(cookie, { path: '/', secure });
  if (!await finishPasskeyLogin(db, admin.canonicalOrigin, binding, body.response)) return passkeyFailure();
  if (!await startSession(db,cookies,secure)) return passkeyFailure(403);
  return json({ ok: true });
};
