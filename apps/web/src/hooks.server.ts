import { env as workerEnv } from 'cloudflare:workers';
import { error, json, redirect } from '@sveltejs/kit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { resolveLocale, t } from '$lib/i18n';
import { actionOriginAccepted, defaultPreferences } from '../../../packages/core/src/preferences.ts';
import { bootstrapMemberId, findAdmin, findWorkspaceSession, hasReadToken, localeCookie, sessionCookie } from '$lib/server/auth';
import { authorizationServer, hasOAuthStorage, mcpIssuerAuthorized, readChallenge, readScope } from '$lib/server/mcp-oauth';
import { themeCookie, themePreference } from '$lib/server/theme';
import { workspaceRouteAllowed } from '$lib/server/workspace-permissions';

const publicRoutes = new Set([
  '/setup','/login','/login/passkey','/join','/join/ceremony','/recover','/recover/ceremony','/language','/theme'
]);

export const handle: Handle = async ({ event, resolve }) => {
  const { url, request, cookies, locals } = event;
  const locale = resolveLocale(null, cookies.get(localeCookie), request.headers.get('accept-language'));
  locals.locale = locale;
  locals.theme = themePreference(cookies.get(themeCookie));
  locals.member = null;
  if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });

  const env = event.platform?.env ?? workerEnv;
  if (!env?.DB) error(503, t(locale, 'error.setupUnavailable'));
  locals.env = env;

  if (url.pathname === '/healthz') {
    const tables = await env.DB.prepare(`SELECT count(*) AS tables FROM sqlite_schema WHERE type='table'
      AND name IN ('admin','workspace_members','workspace_member_sessions')`)
      .first<number>('tables');
    return json({ ok: tables===3 }, { status: tables===3 ? 200 : 503, headers: { 'cache-control': 'no-store' } });
  }

  const admin = await findAdmin(env.DB);
  const member = admin ? await findWorkspaceSession(env.DB,cookies.get(sessionCookie)) : null;
  const session = Boolean(member);
  locals.member = member;
  if (member) locals.theme = member.theme ?? (member.id === bootstrapMemberId ? locals.theme : 'system');
  const machineRoute = url.pathname.startsWith('/api/v1/') || url.pathname === '/mcp';
  const mcpOAuth = Boolean(admin && hasOAuthStorage(env) && url.origin === admin.canonicalOrigin);
  if (url.pathname === '/authorize') {
    if (!mcpOAuth) return new Response(null, { status: 404 });
    if (!session && request.method === 'GET') {
      if (encodeURIComponent(url.search).length > 3000) return new Response(null, { status: 414 });
      cookies.set('finopsdeck_authorize_query', url.search, { path: '/', httpOnly: true, secure: url.protocol === 'https:', sameSite: 'lax', maxAge: 600 });
      redirect(303, '/login');
    }
  }
  if (session && mcpOAuth && url.pathname === '/' && request.method === 'GET') {
    const query = cookies.get('finopsdeck_authorize_query');
    if (query) {
      cookies.delete('finopsdeck_authorize_query', { path: '/' });
      if (query.startsWith('?')) redirect(303, '/authorize' + new URL('/authorize' + query, url.origin).search);
    }
  }
  let authenticated = session || Boolean(machineRoute && admin && await hasReadToken(env.DB, request));
  if (!authenticated && mcpOAuth && url.pathname === '/mcp') {
    const bearer = request.headers.get('authorization')?.match(/^Bearer ([^\s]{1,1024})$/i)?.[1];
    if (bearer) {
      const server = await authorizationServer(url.origin);
      const validated = await server.validateToken(url.origin + '/mcp', bearer, env);
      if (validated && !validated.scope.includes(readScope)) {
        const { insufficientScope } = await import('@cloudflare/workers-oauth-provider');
        return insufficientScope({ ...validated, token: bearer }, [readScope]);
      }
      authenticated = Boolean(validated && validated.audience === url.origin + '/mcp' && validated.expiresAt > Date.now() / 1000 &&
        await mcpIssuerAuthorized(env.DB,validated.userId,validated.props));
    }
  }
  locals.authenticated = authenticated;
  locals.setupComplete = Boolean(admin);
  locals.settings = member
    ? { locale: member.locale, timeZone: member.timeZone, displayCurrency: member.displayCurrency }
    : defaultPreferences;
  locals.locale = resolveLocale(locals.settings.locale, cookies.get(localeCookie), request.headers.get('accept-language'));

  if (machineRoute && !authenticated) {
    return json({ error: { code: 'unauthorized', message: t(locals.locale, 'error.unauthorized') } }, {
      status: 401, headers: { 'www-authenticate': mcpOAuth && url.pathname === '/mcp' ? readChallenge(url.origin) : 'Bearer realm="FinOpsDeck"', 'cache-control': 'no-store' }
    });
  }
  if (!publicRoutes.has(url.pathname) && !authenticated) redirect(303, admin ? '/login' : '/setup');

  const safeMethod = request.method === 'GET' || request.method === 'HEAD';
  const machineBearer = machineRoute && !session && authenticated;
  if (!safeMethod && !machineBearer && !actionOriginAccepted(request.headers.get('origin'), url.origin, admin?.canonicalOrigin)) {
    error(403, t(locals.locale, 'error.unauthorized'));
  }
  if (member && event.route.id && !publicRoutes.has(url.pathname) &&
      !workspaceRouteAllowed(member.role,event.route.id,request.method,url.searchParams,member.id===bootstrapMemberId)) {
    error(403,t(locals.locale,'error.forbidden'));
  }

  const response = await resolve(event, {
    transformPageChunk: ({ html }) => html.replace('%finopsdeck.lang%', locals.locale).replace('%finopsdeck.theme%', locals.theme)
  });
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'private, no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-frame-options', 'DENY');
  // Native form POSTs need a non-null Origin to pass the same-origin check.
  headers.set('referrer-policy', 'same-origin');
  headers.set('x-robots-tag', 'noindex, nofollow');
  if (url.protocol === 'https:') headers.set('strict-transport-security', 'max-age=31536000');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

export const handleError: HandleServerError = ({ event }) => {
  return { message: t(event.locals.locale ?? 'en', 'error.internalError') };
};
