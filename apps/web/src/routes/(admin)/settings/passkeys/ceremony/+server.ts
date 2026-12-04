import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canAttemptLogin, findAdmin, findInstallationAuthority, sessionCookie } from '$lib/server/auth';
import { beginRegistration, finishRegistration, removePasskey } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';

export const POST: RequestHandler = async ({ locals, request, cookies, url, getClientAddress }) => {
  const member = locals.member;
  if (member?.role!=='owner') return passkeyFailure(403);
  const db = locals.env.DB;
  const [admin,authority] = await Promise.all([findAdmin(db),findInstallationAuthority(db)]);
  if (authority?.ownerId!==member.id) return passkeyFailure(403);
  if (!admin || url.origin !== admin.canonicalOrigin || request.headers.get('origin') !== admin.canonicalOrigin) return passkeyFailure(403);
  const session = cookies.get(sessionCookie);
  const body = await passkeyBody(request);
  if (!body) return passkeyFailure();
  if (body.step === 'verify') {
    return await finishRegistration(db,admin.canonicalOrigin,session,body.response,member.id) ? json({ok:true}) : passkeyFailure();
  }
  if (body.step !== 'options' && body.step !== 'remove') return passkeyFailure();
  if (!await canAttemptLogin(db, 'passkey-manage:' + getClientAddress())) return passkeyFailure(429);
  if (body.step === 'remove') {
    return await removePasskey(db,admin.canonicalOrigin,body.id,body.password,member.id,session)
      ? json({ ok: true }) : passkeyFailure();
  }
  const options = await beginRegistration(db,admin.canonicalOrigin,session,body.password,member.id,body.label);
  return options ? json(options) : passkeyFailure();
};
