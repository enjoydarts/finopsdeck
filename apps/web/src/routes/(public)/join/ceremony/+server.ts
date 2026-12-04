import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canAttemptLogin, findAdmin, newWorkspaceSession, persistSession } from '$lib/server/auth';
import { ceremonySeconds, passkeyRegistrationOptions, verifyPasskeyRegistration } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';
import { activateWorkspaceInvitation, consumeInviteChallenge, createInviteChallenge } from '$lib/server/workspace-invitations';
import { createToken } from '../../../../../../../packages/core/src/security.ts';

export const POST: RequestHandler = async ({ locals, cookies, request, url, getClientAddress }) => {
  const db = locals.env.DB;
  const admin = await findAdmin(db);
  if (locals.member || !admin || url.origin !== admin.canonicalOrigin || request.headers.get('origin') !== url.origin) {
    return passkeyFailure(403);
  }
  const body = await passkeyBody(request);
  if (body?.step !== 'options' && body?.step !== 'verify') return passkeyFailure();
  const secure = url.protocol === 'https:';
  const cookie = secure ? '__Host-finopsdeck_join' : 'finopsdeck_join';
  if (body.step === 'options') {
    if (!await canAttemptLogin(db,'join:' + getClientAddress())) return passkeyFailure(429);
    const binding = createToken();
    const options = await createInviteChallenge(db,body.code,url.origin,binding,member=>passkeyRegistrationOptions(url.origin,member));
    if (!options) return passkeyFailure();
    cookies.set(cookie,binding,{ path:'/', httpOnly:true, secure, sameSite:'strict', maxAge:ceremonySeconds });
    return json(options);
  }
  const binding = cookies.get(cookie);
  cookies.delete(cookie,{ path:'/', secure });
  const pending = await consumeInviteChallenge(db,binding,url.origin);
  if (!pending) return passkeyFailure();
  const credential = await verifyPasskeyRegistration(url.origin,pending.challenge,body.response);
  if (!credential) return passkeyFailure();
  const { token, hash, expiresAt } = await newWorkspaceSession();
  if (!await activateWorkspaceInvitation(db,pending,url.origin,credential,{ hash, expiresAt, locale:locals.locale })) {
    return passkeyFailure();
  }
  persistSession(cookies,token,secure);
  return json({ ok:true });
};
