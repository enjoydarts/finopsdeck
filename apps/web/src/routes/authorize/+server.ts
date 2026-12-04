import { t } from '$lib/i18n';
import { readForm } from '$lib/server/forms';
import { sessionCookie } from '$lib/server/auth';
import { authorizationServer, readScope } from '$lib/server/mcp-oauth';
import { consumeMcpConsent, hasMcpConsent, saveMcpConsent } from '$lib/server/workspace-mcp-issuers';
import { digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import type { RequestHandler } from './$types';

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const noStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
function back(location: string) {
  return new Response(null, { status: 303, headers: { ...noStore, location } });
}

// The hook verifies the canonical origin, OAuth storage, role and POST origin.
export const GET: RequestHandler = async ({ locals, request, url, cookies }) => {
  const actor = locals.member;
  const session = cookies.get(sessionCookie);
  if (actor?.role !== 'owner' || !isToken(session)) {
    return new Response(t(locals.locale,'error.forbidden'),{ status:403,headers:noStore });
  }
  const oauth = (await authorizationServer(url.origin)).getOAuthApi(locals.env);
  const { AuthorizationError, authorizationErrorRedirect } = await import('@cloudflare/workers-oauth-provider');
  try {
    const auth = await oauth.parseAuthRequest(request);
    if (url.searchParams.getAll('resource').length !== 1 || url.searchParams.get('resource') !== url.origin + '/mcp') {
      return back(authorizationErrorRedirect(auth, 'invalid_target'));
    }
    if (auth.scope.some((scope) => scope !== readScope)) return back(authorizationErrorRedirect(auth, 'invalid_scope'));
    if (auth.codeChallengeMethod !== 'S256' || !auth.codeChallenge) return back(authorizationErrorRedirect(auth, 'invalid_request'));
    const details = await oauth.describeConsent(auth);
    const consent = await oauth.beginConsent(auth);
    const [sessionHash, handleHash] = await Promise.all([digestToken(session),digestToken(consent.handle)]);
    if (!await saveMcpConsent(locals.env.DB,actor.id,sessionHash,handleHash)) {
      return new Response(t(locals.locale,'error.forbidden'),{ status:403,headers:noStore });
    }
    const locale = locals.locale;
    const title = escape(t(locale, 'mcpOAuth.approve'));
    consent.headers.set('content-type', 'text/html; charset=utf-8');
    consent.headers.set('cache-control', 'no-store');
    consent.headers.set('content-security-policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    return new Response(`<!doctype html><html lang="${escape(locale)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · FinOpsDeck</title><main>
      <h1>${title}</h1><p><strong>${escape(details.clientName)}</strong></p>
      <p>${escape(t(locale, 'mcpOAuth.scope'))} <code>${readScope}</code></p>
      <p>${escape(t(locale, 'mcpOAuth.callback'))} <strong>${escape(details.redirectHost)}</strong></p>
      ${details.redirectIsLoopback ? `<p>${escape(t(locale, 'mcpOAuth.local'))}</p>` : ''}
      <form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(consent.handle)}">
      <button name="decision" value="deny">${escape(t(locale, 'common.cancel'))}</button>
      <button name="decision" value="approve">${title}</button></form></main></html>`, { headers: consent.headers });
  } catch (cause) {
    if (!(cause instanceof AuthorizationError)) throw cause;
    return cause.redirectTo ? back(cause.redirectTo) : new Response(t(locals.locale, 'error.invalidForm'), { status: 400, headers: noStore });
  }
};

export const POST: RequestHandler = async ({ locals, request, url, cookies }) => {
  const actor = locals.member;
  const session = cookies.get(sessionCookie);
  if (actor?.role !== 'owner' || !isToken(session)) {
    return new Response(t(locals.locale,'error.forbidden'),{ status:403,headers:noStore });
  }
  const oauth = (await authorizationServer(url.origin)).getOAuthApi(locals.env);
  const { AuthorizationError } = await import('@cloudflare/workers-oauth-provider');
  const form = await readForm(request, locals.locale);
  const handle = form.get('handle');
  const decision = form.get('decision');
  const invalid = () => new Response(t(locals.locale,'error.invalidForm'),{ status:400,headers:noStore });
  const inactive = () => new Response(t(locals.locale,'mcpOAuth.issuerInactive'),{ status:400,headers:noStore });
  if (typeof handle !== 'string' || (decision !== 'deny' && decision !== 'approve')) return invalid();
  const [sessionHash, handleHash] = await Promise.all([digestToken(session),digestToken(handle)]);
  const db = locals.env.DB;
  if (!await hasMcpConsent(db,actor.id,sessionHash,handleHash)) return inactive();
  const consume = () => consumeMcpConsent(db,actor.id,sessionHash,handleHash);
  try {
    if (decision === 'deny') {
      const denied = await oauth.denyConsent(request, handle);
      if ((await consume()) === null) return inactive();
      return new Response(null, { status: 303, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [readScope] });
    const issuerEpoch = await consume();
    if (issuerEpoch === null) return inactive();
    const grant = await oauth.completeAuthorization({
      request:approved.request,scope:[readScope],userId:actor.id,metadata:{},props:{ issuerEpoch }
    });
    approved.headers.set('location', grant.redirectTo);
    return new Response(null, { status: 303, headers: approved.headers });
  } catch (cause) {
    if (!(cause instanceof AuthorizationError)) throw cause;
    return invalid();
  }
};
