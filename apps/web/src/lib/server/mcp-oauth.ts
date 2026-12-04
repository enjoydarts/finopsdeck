import { isToken } from '../../../../../packages/core/src/security.ts';
import { t } from '../i18n.ts';
import { bootstrapMemberId } from './auth.ts';
import { mcpIssuerEpoch } from './workspace-mcp-issuers.ts';
export { hasOAuthStorage } from './workspace-mcp-issuers.ts';

export const readScope = 'mcp:read';
export const protectedMetadata = '/.well-known/oauth-protected-resource';
export const authorizationMetadata = '/.well-known/oauth-authorization-server';

export async function mcpIssuerAuthorized(db: D1Database, userId: string, props: unknown): Promise<boolean> {
  if (userId === 'admin') return await mcpIssuerEpoch(db,bootstrapMemberId) === 0;
  if (userId !== bootstrapMemberId && !isToken(userId)) return false;
  const epoch = props && typeof props === 'object' && 'issuerEpoch' in props ? props.issuerEpoch : undefined;
  return typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0 && await mcpIssuerEpoch(db,userId) === epoch;
}

export async function authorizationServer(origin: string) {
  // SvelteKit analyzes routes in Node. Cloudflare's WorkerEntrypoint exists in workerd.
  const { OAuthAuthorizationServer, OAuthError } = await import('@cloudflare/workers-oauth-provider');
  const resource = origin + '/mcp';
  return new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [resource],
    scopesSupported: [readScope],
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 86400,
    clientIdMetadataDocumentEnabled: false,
    tokenExchangeCallback: async ({ env, userId, props }) => {
      if (!await mcpIssuerAuthorized(env.DB,userId,props)) {
        // Token endpoint error descriptions use the ASCII subset in RFC 6749 section 5.2.
        throw new OAuthError('invalid_grant',{ description:t('en','mcpOAuth.issuerInactive') });
      }
    }
  });
}

export function readChallenge(origin: string) {
  return `Bearer realm="FinOpsDeck", scope="${readScope}", resource_metadata="${origin}${protectedMetadata}/mcp"`;
}
