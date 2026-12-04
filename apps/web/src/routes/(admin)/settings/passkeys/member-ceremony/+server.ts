import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { bootstrapMemberId, canAttemptLogin, findAdmin, sessionCookie } from '$lib/server/auth';
import { passkeyAuthenticationOptions, passkeyRegistrationOptions, verifyPasskeyAssertion, verifyPasskeyRegistration } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';
import {
  addMemberPasskey, consumeMemberPasskeyChallenge, listMemberPasskeys, memberHasPasskeyCapacity, removeMemberPasskey, saveMemberPasskeyChallenge
} from '$lib/server/member-passkey-store';
import { digestToken, isToken } from '../../../../../../../../packages/core/src/security.ts';

export const POST: RequestHandler = async ({ locals, request, cookies, url, getClientAddress }) => {
  const actor = locals.member;
  const session = cookies.get(sessionCookie);
  if (!actor || actor.id === bootstrapMemberId || !isToken(session)) return passkeyFailure(403);
  const db = locals.env.DB;
  const admin = await findAdmin(db);
  if (!admin || admin.canonicalOrigin !== url.origin || request.headers.get('origin') !== url.origin) return passkeyFailure(403);
  const body = await passkeyBody(request);
  if (!body) return passkeyFailure();
  const context = {memberId:actor.id,sessionHash:await digestToken(session),origin:url.origin};

  if (body.step === 'register') {
    const pending = await consumeMemberPasskeyChallenge(db,context,'register');
    if (!pending?.label || !pending.credentialId) return passkeyFailure();
    const credential = await verifyPasskeyRegistration(url.origin,pending.challenge,body.response);
    if (!credential || !await addMemberPasskey(db,context,pending.label,pending.credentialId,credential)) return passkeyFailure();
    return json({ok:true});
  }

  if (body.step === 'approve') {
    const pending = await consumeMemberPasskeyChallenge(db,context,'authorize');
    const proof = body.response;
    if (!pending || !proof || typeof proof !== 'object' || !('id' in proof) || typeof proof.id !== 'string' ||
      !await verifyPasskeyAssertion(db,url.origin,pending.challenge,proof,actor.id)) return passkeyFailure();
    if (pending.action === 'remove') {
      if (!pending.credentialId || !await removeMemberPasskey(db,context,pending.credentialId,proof.id)) return passkeyFailure();
      return json({ok:true});
    }
    if (!await memberHasPasskeyCapacity(db,actor.id)) return passkeyFailure();
    const [keys,displayName] = await Promise.all([
      listMemberPasskeys(db,actor.id,url.origin),
      db.prepare('SELECT display_name FROM workspace_members WHERE id=?').bind(actor.id).first<string>('display_name')
    ]);
    const options = await passkeyRegistrationOptions(url.origin,{id:actor.id,displayName:displayName ?? 'FinOpsDeck'},keys);
    if (!await saveMemberPasskeyChallenge(db,context,{
      purpose:'register',action:'add',label:pending.label,credentialId:proof.id,challenge:options.challenge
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
