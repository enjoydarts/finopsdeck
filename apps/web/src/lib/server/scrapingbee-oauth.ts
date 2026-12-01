import { decimal, JsonNumber, ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import {
  beginOAuthAttempt, consumeOAuthAttempt, oauthToken, ReauthorizationRequired,
  registeredClient, rotateOAuthGrant, saveOAuthGrant
} from './outbound-oauth-store.ts';
import {
  scrapingBeeFetch, scrapingBeeIssuer, scrapingBeeMcpUsage, scrapingBeeOAuthJson, scrapingBeeResource
} from './scrapingbee-mcp.ts';

const provider = { id: 'scrapingbee', issuer: scrapingBeeIssuer, name: 'ScrapingBee' } as const;
const transport = 'scrapingbee-mcp';
const scope = 'mcp';
const invalid = () => new ProviderError('invalid_response');
type Values = Record<string, string>;

const includes = (value: unknown, member: string) => Array.isArray(value) && value.includes(member);
async function discover(fetcher: typeof fetch) {
  const resource = await scrapingBeeOAuthJson('/.well-known/oauth-protected-resource', { method: 'GET' }, fetcher);
  if (resource.resource !== scrapingBeeResource || !includes(resource.authorization_servers, scrapingBeeIssuer) ||
    !includes(resource.scopes_supported, scope) || !includes(resource.bearer_methods_supported, 'header')) throw invalid();
  const authority = await scrapingBeeOAuthJson('/.well-known/oauth-authorization-server', { method: 'GET' }, fetcher);
  if (authority.issuer !== scrapingBeeIssuer ||
    authority.authorization_endpoint !== scrapingBeeIssuer + '/authorize' ||
    authority.token_endpoint !== scrapingBeeIssuer + '/token' ||
    authority.registration_endpoint !== scrapingBeeIssuer + '/register' ||
    authority.revocation_endpoint !== scrapingBeeIssuer + '/revoke' ||
    authority.authorization_response_iss_parameter_supported !== true ||
    !includes(authority.revocation_endpoint_auth_methods_supported, 'none') ||
    !includes(authority.response_types_supported, 'code') ||
    !includes(authority.scopes_supported, scope) ||
    !includes(authority.grant_types_supported, 'authorization_code') ||
    !includes(authority.grant_types_supported, 'refresh_token') ||
    !includes(authority.token_endpoint_auth_methods_supported, 'none') ||
    !includes(authority.code_challenge_methods_supported, 'S256')) throw invalid();
}

async function register(redirectUri: string, fetcher: typeof fetch) {
  const registration = await scrapingBeeOAuthJson('/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'FinOpsDeck', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope
    })
  }, fetcher);
  if (Object.hasOwn(registration, 'error') || !oauthToken(registration.client_id) || registration.token_endpoint_auth_method !== 'none' ||
    !Array.isArray(registration.redirect_uris) || registration.redirect_uris.length !== 1 ||
    registration.redirect_uris[0] !== redirectUri || registration.client_secret !== undefined ||
    (registration.scope !== undefined && registration.scope !== scope)) throw invalid();
  return { clientId: registration.client_id };
}

export async function beginScrapingBeeOAuth(env: Env, session: unknown, origin: string, label: string,
  reconnectId?: string, fetcher: typeof fetch = fetch) {
  // The vendor report identifies no durable payer for safe credential replacement.
  if (reconnectId !== undefined) throw invalid();
  const params = await beginOAuthAttempt(provider, env, session, origin, label, reconnectId, async (uri) => {
    await discover(fetcher);
    return registeredClient(env, uri, () => register(uri, fetcher));
  });
  return scrapingBeeIssuer + '/authorize?' + new URLSearchParams({ ...params, scope, resource: scrapingBeeResource });
}

async function exchange(clientId: string, params: Values, fetcher: typeof fetch, previousRefresh?: string) {
  if (!oauthToken(clientId)) throw invalid();
  const response = await scrapingBeeOAuthJson('/token', {
    method: 'POST', body: new URLSearchParams({ ...params, client_id: clientId, resource: scrapingBeeResource })
  }, fetcher);
  const accessToken = response.access_token;
  const refreshToken = response.refresh_token === undefined ? previousRefresh : response.refresh_token;
  try {
    if (!(response.expires_in instanceof JsonNumber)) throw invalid();
    const expires = Number(decimal(response.expires_in, true));
    if (Object.hasOwn(response, 'error') || !oauthToken(accessToken) || !oauthToken(refreshToken) ||
      typeof response.token_type !== 'string' || response.token_type.toLowerCase() !== 'bearer' ||
      (response.scope !== undefined && response.scope !== scope) ||
      (response.resource !== undefined && response.resource !== scrapingBeeResource) ||
      (response.audience !== undefined && response.audience !== scrapingBeeResource) ||
      !Number.isSafeInteger(expires) || expires <= 0 || expires > 31 * 86400) throw invalid();
    return { transport, clientId, accessToken, refreshToken, expiresAt: String(Date.now() + expires * 1000) };
  } catch {
    await revokeScrapingBeeOAuth({ transport, clientId, accessToken: oauthToken(accessToken) ? accessToken : '',
      refreshToken: oauthToken(response.refresh_token) ? response.refresh_token : '' }, fetcher);
    throw invalid();
  }
}

export async function finishScrapingBeeOAuth(env: Env, session: unknown, callback: URL,
  fetcher: typeof fetch = fetch): Promise<string | null> {
  const result = await consumeOAuthAttempt(provider, env, session, callback, true);
  if (!result) return null;
  const grant = await exchange(result.clientId, result.params, fetcher);
  try {
    const page = await scrapingBeeMcpUsage(grant.accessToken, new Date().toISOString(), fetcher);
    if (page.error || !page.observations.some((point) => point.metricId !== 'scrapingbee.renewal_scheduled'))
      throw invalid();
    return await saveOAuthGrant(env, provider, result.attempt, grant);
  } catch (error) {
    await revokeScrapingBeeOAuth(grant, fetcher);
    throw error;
  }
}

export async function revokeScrapingBeeOAuth(values: Values, fetcher: typeof fetch = fetch) {
  const {clientId} = values;
  if (values.transport !== transport || !oauthToken(clientId)) return false;
  const tokens = [
    ['access_token', values.accessToken], ['refresh_token', values.refreshToken]
  ].filter(([, token]) => oauthToken(token));
  const flags = await Promise.all(tokens.map(async ([hint, token]) => {
    try {
      const response = await scrapingBeeFetch('/revoke', { method: 'POST', body: new URLSearchParams({
        token: token!, token_type_hint: hint!, client_id: clientId
      }) }, fetcher);
      await response.body?.cancel();
      return response.status === 200;
    } catch {
      return false;
    }
  }));
  return flags.length > 0 && flags.every(Boolean);
}

export async function collectScrapingBeeOAuth(env: Env, id: string, encrypted: string, values: Values, asOf: string,
  fetcher: typeof fetch = fetch, receivedAt?: () => string) {
  if (values.transport !== transport || !oauthToken(values.refreshToken) || !oauthToken(values.accessToken) ||
    !oauthToken(values.clientId) || !/^\d{13}$/.test(values.expiresAt ?? '')) throw new ReauthorizationRequired();
  const refresh = () => rotateOAuthGrant(env, id, encrypted, () => exchange(values.clientId!, {
    grant_type: 'refresh_token', refresh_token: values.refreshToken!
  }, fetcher, values.refreshToken), (grant) => revokeScrapingBeeOAuth(grant, fetcher));
  const expiring = Number(values.expiresAt) <= Date.now() + 60_000;
  const grant = expiring ? await refresh() : values;
  try {
    return await scrapingBeeMcpUsage(grant.accessToken!, asOf, fetcher, receivedAt);
  } catch (error) {
    if (!(error instanceof ProviderError) || error.code !== 'unauthorized') throw error;
    if (expiring || error.httpStatus !== 401) throw new ReauthorizationRequired(error.sources);
  }
  const renewed = await refresh();
  try {
    return await scrapingBeeMcpUsage(renewed.accessToken, asOf, fetcher, receivedAt);
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'unauthorized') throw new ReauthorizationRequired(error.sources);
    throw error;
  }
}
