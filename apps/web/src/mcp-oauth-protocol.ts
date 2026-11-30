import { authorizationMetadata, authorizationServer, hasOAuthStorage, protectedMetadata, readScope } from './lib/server/mcp-oauth.ts';
import { readBoundedBody } from './lib/server/request-body.ts';

const protocolPaths = new Set([authorizationMetadata, protectedMetadata, protectedMetadata + '/mcp', '/oauth/token']);
const invalidTarget = 'invalid_target';
const noStore = { 'cache-control': 'no-store' };

// Protocol clients post URL-encoded token requests without a browser Origin. Handle these
// endpoints before SvelteKit's form-action CSRF checks, keeping those checks on admin pages.
export async function oauthProtocol(request: Request, env: Env, ctx: ExecutionContext, web: () => Promise<Response>) {
  const url = new URL(request.url);
  if (!protocolPaths.has(url.pathname)) return web();
  if (!hasOAuthStorage(env)) return new Response(null, { status: 404, headers: noStore });
  const origin = await env.DB.prepare('SELECT canonical_origin FROM admin WHERE id = 1').first<string>('canonical_origin');
  if (!origin || url.origin !== origin) return new Response(null, { status: 404, headers: noStore });

  if (url.pathname.startsWith(protectedMetadata)) {
    const headers = { ...noStore, 'access-control-allow-origin': '*', allow: 'GET, HEAD, OPTIONS' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers });
    const metadata = Response.json({ resource: origin + '/mcp', authorization_servers: [origin], scopes_supported: [readScope], bearer_methods_supported: ['header'] }, { headers });
    return request.method === 'HEAD' ? new Response(null, { headers: metadata.headers }) : metadata;
  }

  if (url.pathname === '/oauth/token' && request.method === 'POST') {
    const bytes = await readBoundedBody(request, 16 * 1024);
    if (!bytes) return new Response(null, { status: 413, headers: noStore });
    // The provider permits compatible URL variants. This instance issues tokens only for
    // the exact MCP URL and requires the resource on code and refresh exchanges.
    const params = new URLSearchParams(new TextDecoder().decode(bytes));
    if (params.has('grant_type') && (params.getAll('resource').length !== 1 || params.get('resource') !== origin + '/mcp')) {
      return Response.json({ error: invalidTarget }, { status: 400, headers: noStore });
    }
    request = new Request(request.url, { method: 'POST', headers: request.headers, body: bytes });
  }
  return (await authorizationServer(origin)).fetch(request, env, ctx);
}
