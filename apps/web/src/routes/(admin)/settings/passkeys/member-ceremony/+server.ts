import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { bootstrapMemberId, canAttemptLogin, findAdmin, sessionCookie } from '$lib/server/auth';
import { passkeyAuthenticationOptions, passkeyRegistrationOptions, verifyPasskeyAssertion, verifyPasskeyRegistration } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';
import {
  addMemberPasskey, consumeMemberPasskeyChallenge, listMemberPasskeys, memberHasPasskeyCapacity,
  memberPasskeyAccount, removeMemberPasskey, saveMemberPasskeyChallenge
} from '$lib/server/member-passkey-store';
import { digestToken, isToken } from '../../../../../../../../packages/core/src/security.ts';

export const POST: RequestHandler = async ({ locals, request, cookies, url, getClientAddress }) => {
  const actor = locals.member;
  const session = cookies.get(sessionCookie);
  if (!actor || !isToken(session)) return passkeyFailure(403);
  const db = locals.env.DB;
  const admin = await findAdmin(db);
  if (!admin || admin.canonicalOrigin !== url.origin || request.headers.get('origin') !== url.origin) return passkeyFailure(403);
  if (actor.id === bootstrapMemberId && !await memberPasskeyAccount(db,actor.id)) return passkeyFailure(403);
  const body = await passkeyBody(request);
  if (!body) return passkeyFailure();
  const context = {memberId:actor.id,sessionHash:await digestToken(session),origin:url.origin};

  if (body.step === 'register') {
    const pending = await consumeMemberPasskeyChallenge(db,context,'register');
    if (!pending?.label || !pending.credentialId || !pending.authorizingPublicKey) return passkeyFailure();
    const credential = await verifyPasskeyRegistration(url.origin,pending.challenge,body.response);
    if (!credential || !await addMemberPasskey(db,context,pending.label,pending.credentialId,credential,pending.authorizingPublicKey)) return passkeyFailure();
    return json({ok:true});
  }

  if (body.step === 'approve') {
    const pending = await consumeMemberPasskeyChallenge(db,context,'authorize');
    if (!pending) return passkeyFailure();
    const proof = await verifyPasskeyAssertion(db,url.origin,pending.challenge,body.response,actor.id);
    if (!proof) return passkeyFailure();
    if (pending.action === 'remove') {
      if (!pending.credentialId || !await removeMemberPasskey(db,context,pending.credentialId,proof.credentialId,proof.publicKey)) return passkeyFailure();
      return json({ok:true});
    }
    if (!await memberHasPasskeyCapacity(db,actor.id)) return passkeyFailure();
    const [keys,account] = await Promise.all([
      listMemberPasskeys(db,actor.id,url.origin),
      memberPasskeyAccount(db,actor.id)
    ]);
    if (!account) return passkeyFailure();
    const options = await passkeyRegistrationOptions(url.origin,account,keys);
    if (!await saveMemberPasskeyChallenge(db,context,{
      purpose:'register',action:'add',label:pending.label,credentialId:proof.credentialId,
      authorizingPublicKey:proof.publicKey,challenge:options.challenge
    })) return passkeyFailure();
    return json(options);
  }

  if (body.step !== 'authorize' || (body.action !== 'add' && body.action !== 'remove')) return passkeyFailure();
  const label = body.action === 'add' && typeof body.label === 'string' ? body.label.trim() : null;
  if (body.action === 'add' && (!label || label.length > 80 || /\p{Cc}/u.test(label))) return passkeyFailure();
  if (!await canAttemptLogin(db,'member-passkey:' + getClientAddress())) return passkeyFailure(429);
  if (body.action === 'add' && !await memberHasPasskeyCapacity(db,actor.id)) return passkeyFailure();
  const keys = await listMemberPasskeys(db,actor.id,url.origin);
  const target = body.action === 'remove' ? keys.find(key=>key.id===body.id) : undefined;
  if (body.action === 'remove' && (!target || keys.length < 2)) return passkeyFailure();
  const options = await passkeyAuthenticationOptions(url.origin);
  if (!await saveMemberPasskeyChallenge(db,context,{
    purpose:'authorize',action:body.action,label,credentialId:target?.id ?? null,challenge:options.challenge
  })) return passkeyFailure();
  return json(options);
};
