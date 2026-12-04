import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canAttemptLogin, findAdmin, findInstallationAuthority, sessionCookie } from '$lib/server/auth';
import { hasPasskey, verifyPasskeyAssertion } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';
import { applyWorkspaceMemberChange, parseWorkspaceMemberChange } from '$lib/server/workspace-member-administration';
import { beginMemberReauth, consumeMemberReauth } from '$lib/server/workspace-member-reauth';
import { digestToken, isToken, sameToken } from '../../../../../../../../packages/core/src/security.ts';

function unavailable() {
  return json({ error:'team.changeUnavailable' },{ status:409 });
}

export const POST: RequestHandler = async ({ locals, request, cookies, url, getClientAddress }) => {
  const db = locals.env.DB;
  const actor = locals.member;
  const token = cookies.get(sessionCookie);
  if (actor?.role !== 'owner' || !isToken(token)) return passkeyFailure(403);
  const admin = await findAdmin(db);
  if (!admin || admin.canonicalOrigin !== url.origin || request.headers.get('origin') !== url.origin) return passkeyFailure(403);
  const body = await passkeyBody(request);
  const hash = await digestToken(token);
  if (body?.step === 'verify') {
    const pending = await consumeMemberReauth(db,url.origin,actor.id,hash);
    if (!pending || !await verifyPasskeyAssertion(db,url.origin,pending.challenge,body.response,actor.id)) return passkeyFailure();
    return await applyWorkspaceMemberChange(db,actor.id,hash,pending) ? json({ ok:true }) : unavailable();
  }
  if (body?.step !== 'options' && body?.step !== 'accessKey') return passkeyFailure();
  const change = body.change && typeof body.change === 'object' ? parseWorkspaceMemberChange(body.change) : null;
  if (!change) return json({ error:'error.invalidForm' },{ status:400 });
  if (body.step === 'accessKey') {
    const authority = await findInstallationAuthority(db);
    if (actor.id!==authority?.ownerId) return json({error:'error.forbidden'},{status:403});
    if (!await canAttemptLogin(db,'team-approval:' + getClientAddress())) return passkeyFailure(429);
    if (!await sameToken(body.password,authority.accessHash)) return json({ error:'error.incorrectPassword' },{ status:400 });
    return await applyWorkspaceMemberChange(db,actor.id,hash,change) ? json({ ok:true }) : unavailable();
  }
  if (!await canAttemptLogin(db,'team-approval:' + getClientAddress())) return passkeyFailure(429);
  if (!await hasPasskey(db,url.origin,actor.id)) return passkeyFailure();
  const options = await beginMemberReauth(db,url.origin,actor.id,hash,change);
  return options ? json(options) : unavailable();
};
