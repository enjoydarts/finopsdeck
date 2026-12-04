import { json } from '@sveltejs/kit';
import { canAttemptLogin, sessionCookie } from '$lib/server/auth';
import { passkeyAuthenticationOptions, verifyPasskeyAssertion } from '$lib/server/passkeys';
import { passkeyBody, passkeyFailure } from '$lib/server/passkeys-request';
import {
  consumeInstallationTransferChallenge, finalizeInstallationTransfer, parseInstallationTransferOperation,
  saveInstallationTransferChallenge
} from '$lib/server/workspace-installation-transfer';
import { digestToken, isToken, sameToken } from '../../../../../../../../../packages/core/src/security.ts';
import type { RequestHandler } from './$types';

const unavailable = () => json({error:'team.changeUnavailable'},{status:409});

export const POST: RequestHandler = async ({locals,request,cookies,url,getClientAddress}) => {
  const member = locals.member;
  const token = cookies.get(sessionCookie);
  const origin = url.origin;
  if (member?.role !== 'owner' || !isToken(token) || request.headers.get('origin') !== origin) return passkeyFailure(403);
  const db = locals.env.DB;
  const body = await passkeyBody(request);
  if (body?.step !== 'options' && body?.step !== 'verify') return passkeyFailure();
  const actor = {memberId:member.id,sessionHash:await digestToken(token),origin};

  if (body.step === 'options') {
    const operation = parseInstallationTransferOperation(body);
    if (!operation) return passkeyFailure();
    if (!await canAttemptLogin(db,`installation-transfer:${getClientAddress()}:${member.id}`)) return passkeyFailure(429);
    const options = await passkeyAuthenticationOptions(origin);
    if (!await saveInstallationTransferChallenge(db,actor,operation,options.challenge)) return unavailable();
    const keys = await db.prepare(`SELECT credential_id AS id FROM workspace_installation_owner_keys
      WHERE owner_id=? AND origin=? ORDER BY id LIMIT 20`).bind(member.id,origin).all<{id:string}>();
    if (!keys.results.length) return unavailable();
    return json({...options,timeout:120_000,allowCredentials:keys.results.map(({id})=>({id,type:'public-key'}))});
  }

  const pending = await consumeInstallationTransferChallenge(db,actor);
  if (!pending) return unavailable();
  let accessHash: string | undefined;
  if (pending.action === 'accept') {
    if (!isToken(body.newAccessKey) || await sameToken(body.newAccessKey,await digestToken(locals.env.SETUP_TOKEN))) {
      return json({error:'error.invalidPassword'},{status:400});
    }
    accessHash = await digestToken(body.newAccessKey);
  }
  const proof = await verifyPasskeyAssertion(db,origin,pending.challenge,body.response,member.id);
  if (!proof) return passkeyFailure();
  if (!await finalizeInstallationTransfer(db,actor,pending,proof,accessHash)) return unavailable();
  if (pending.action === 'accept') cookies.delete(sessionCookie,{path:'/',secure:url.protocol==='https:'});
  return json({ok:true});
};
