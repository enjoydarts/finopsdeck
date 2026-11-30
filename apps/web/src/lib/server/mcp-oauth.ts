export const readScope = 'mcp:read';
export const protectedMetadata = '/.well-known/oauth-protected-resource';
export const authorizationMetadata = '/.well-known/oauth-authorization-server';

export function hasOAuthStorage(env: Env): env is Env & { OAUTH_KV: KVNamespace } {
  return 'OAUTH_KV' in env && Boolean(env.OAUTH_KV);
}

export async function authorizationServer(origin: string) {
  // SvelteKit analyzes routes in Node. Cloudflare's WorkerEntrypoint exists in workerd.
  const { OAuthAuthorizationServer } = await import('@cloudflare/workers-oauth-provider');
  return new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [origin + '/mcp'],
    scopesSupported: [readScope],
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 86400,
    clientIdMetadataDocumentEnabled: false
  });
}

export function readChallenge(origin: string) {
  return `Bearer realm="FinOpsDeck", scope="${readScope}", resource_metadata="${origin}${protectedMetadata}/mcp"`;
}
