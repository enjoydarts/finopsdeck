import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canAttemptLogin, findAdmin, newWorkspaceSession, persistSession } from '$lib/server/auth';
import { ceremonySeconds, passkeyRegistrationOptions, verifyPasskeyRegistration } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';
import { completeWorkspaceRecovery, consumeRecoveryEnrollment, startRecoveryEnrollment } from '$lib/server/workspace-passkey-recovery';
import { createToken } from '../../../../../../../packages/core/src/security.ts';

export const POST: RequestHandler = async ({ locals, cookies, request, url, getClientAddress }) => {
  const db = locals.env.DB;
  const admin = await findAdmin(db);
  if (locals.member || !admin || admin.canonicalOrigin !== url.origin || request.headers.get('origin') !== url.origin) {
    return passkeyFailure(403);
  }
  const body = await passkeyBody(request);
  if (body?.step !== 'options' && body?.step !== 'verify') return passkeyFailure();
  const secure = url.protocol === 'https:';
  const cookie = secure ? '__Host-finopsdeck_recover' : 'finopsdeck_recover';
  if (body.step === 'options') {
    if (!await canAttemptLogin(db,'recover:' + getClientAddress())) return passkeyFailure(429);
    const binding = createToken();
    const options = await startRecoveryEnrollment(db,body.code,url.origin,binding,account=>
      passkeyRegistrationOptions(url.origin,account,account.credentialIds.map(id=>({id}))));
    if (!options) return passkeyFailure();
    cookies.set(cookie,binding,{path:'/',httpOnly:true,secure,sameSite:'strict',maxAge:ceremonySeconds});
    return json(options);
  }
  const binding = cookies.get(cookie);
  cookies.delete(cookie,{path:'/',secure});
  const pending = await consumeRecoveryEnrollment(db,binding,url.origin);
  if (!pending) return passkeyFailure();
  const credential = await verifyPasskeyRegistration(url.origin,pending.challenge,body.response);
  if (!credential) return passkeyFailure();
  const {token,hash,expiresAt} = await newWorkspaceSession();
  if (!await completeWorkspaceRecovery(db,pending,url.origin,credential,{hash,expiresAt})) return passkeyFailure();
  persistSession(cookies,token,secure);
  return json({ok:true});
};
