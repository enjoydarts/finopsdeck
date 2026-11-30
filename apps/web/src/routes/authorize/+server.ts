import { t } from '$lib/i18n';
import { readForm } from '$lib/server/forms';
import { authorizationServer, readScope } from '$lib/server/mcp-oauth';
import type { RequestHandler } from './$types';

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const noStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
function back(location: string) {
  return new Response(null, { status: 303, headers: { ...noStore, location } });
}

// hooks.server verifies the canonical origin, the OAUTH_KV binding, the administrator's
// browser session and (for POST) the form Origin before dispatching this route.
export const GET: RequestHandler = async ({ locals, request, url }) => {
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
    const locale = locals.locale;
    const title = escape(t(locale, 'mcpOAuth.approve'));
    consent.headers.set('content-type', 'text/html; charset=utf-8');
    consent.headers.set('referrer-policy', 'no-referrer');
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

export const POST: RequestHandler = async ({ locals, request, url }) => {
  const oauth = (await authorizationServer(url.origin)).getOAuthApi(locals.env);
  const { AuthorizationError } = await import('@cloudflare/workers-oauth-provider');
  const form = await readForm(request, locals.locale);
  const handle = form.get('handle');
  const decision = form.get('decision');
  if (typeof handle !== 'string' || !['deny', 'approve'].includes(String(decision))) {
    return new Response(t(locals.locale, 'error.invalidForm'), { status: 400, headers: noStore });
  }
  try {
    if (decision === 'deny') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 303, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [readScope] });
    const grant = await oauth.completeAuthorization({ request: approved.request, scope: [readScope], userId: 'admin', metadata: {}, props: {} });
    approved.headers.set('location', grant.redirectTo);
    return new Response(null, { status: 303, headers: approved.headers });
  } catch (cause) {
    if (!(cause instanceof AuthorizationError)) throw cause;
    return new Response(t(locals.locale, 'error.invalidForm'), { status: 400, headers: noStore });
  }
};
