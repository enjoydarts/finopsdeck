import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canAttemptLogin, findAdmin, findInstallationAuthority, sessionCookie } from '$lib/server/auth';
import { hasPasskey, passkeyAuthenticationOptions, verifyPasskeyAssertion } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';
import {
  consumeRecoveryApproval, parseRecoveryOperation, performRecoveryOperation, readRecoveryApproval, saveRecoveryApproval
} from '$lib/server/workspace-passkey-recovery';
import { digestToken, isToken, sameToken } from '../../../../../../../../../packages/core/src/security.ts';

function unavailable() {
  return json({error:'team.changeUnavailable'},{status:409});
}

export const POST: RequestHandler = async ({ locals, request, cookies, url, getClientAddress }) => {
  const owner = locals.member;
  const session = cookies.get(sessionCookie);
  if (owner?.role !== 'owner' || !isToken(session)) return passkeyFailure(403);
  const db = locals.env.DB;
  const admin = await findAdmin(db);
  if (!admin || admin.canonicalOrigin !== url.origin || request.headers.get('origin') !== url.origin) return passkeyFailure(403);
  const body = await passkeyBody(request);
  const actor = {memberId:owner.id,sessionHash:await digestToken(session)};
  if (body?.step === 'verify') {
    const pending = await consumeRecoveryApproval(db,actor,url.origin);
    const proof = pending && await verifyPasskeyAssertion(db,url.origin,pending.challenge,body.response,owner.id);
    if (!pending || !proof) return passkeyFailure();
    const result = await performRecoveryOperation(db,actor,pending.approval,proof);
    return result.ok ? json(result) : unavailable();
  }
  if (body?.step !== 'options' && body?.step !== 'accessKey') return passkeyFailure();
  const operation = parseRecoveryOperation(body.operation);
  if (!operation) return json({error:'error.invalidForm'},{status:400});
  const authority = body.step==='accessKey' ? await findInstallationAuthority(db) : null;
  if (body.step === 'accessKey' && actor.memberId !== authority?.ownerId) return json({error:'error.forbidden'},{status:403});
  if (authority && operation.targetId===actor.memberId) return json({error:'error.invalidForm'},{status:400});
  if (!await canAttemptLogin(db,'recovery-approval:' + getClientAddress())) return passkeyFailure(429);
  if (authority && !await sameToken(body.password,authority.accessHash)) {
    return json({error:'error.incorrectPassword'},{status:400});
  }
  const approval = await readRecoveryApproval(db,actor,operation);
  if (!approval || approval.origin !== url.origin) return unavailable();
  if (body.step === 'accessKey') {
    const result = await performRecoveryOperation(db,actor,approval);
    return result.ok ? json(result) : unavailable();
  }
  if (!await hasPasskey(db,url.origin,actor.memberId)) return passkeyFailure();
  const options = await passkeyAuthenticationOptions(url.origin);
  return await saveRecoveryApproval(db,actor,url.origin,approval,options.challenge)
    ? json({...options,timeout:120_000}) : unavailable();
};
