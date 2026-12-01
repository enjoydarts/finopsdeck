import { object, ProviderError, type CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import type { BirdRegion } from '../../../../../packages/plugin-sdk/src/bird.ts';
import { findProvider } from '../../../../../packages/providers/src/catalog.ts';
import { readBirdWallets } from '../../../../../packages/providers/bird/adapter.ts';
import {
  beginOAuthAttempt, consumeOAuthAttempt, oauthToken, registeredClient, ReauthorizationRequired,
  rotateOAuthGrant, saveOAuthGrant
} from './outbound-oauth-store.ts';
import { readBoundedBody } from './request-body.ts';

export const birdIssuer = 'https://platform.bird.com';
const provider = { id: 'bird', issuer: birdIssuer, name: 'Bird' } as const;
const resource = 'https://mcp.bird.com';
const scope = 'org:billing:read';
const authorize = birdIssuer + '/v1/oauth/authorize';
const register = birdIssuer + '/v1/oauth/register';
const tokenEndpoint = birdIssuer + '/v1/oauth/token';
const revoke = birdIssuer + '/v1/oauth/revoke';
const walletManifest = findProvider('bird')!;
const invalid = () => new ProviderError('invalid_response');
const authorizationDenied = 'unauthorized' as const;
const denied = () => new ReauthorizationRequired([{id: 'bird-wallets', status: 'unavailable', error: authorizationDenied}]);
type Values = Record<string, string>;

async function json(url: string, init: RequestInit, fetcher: typeof fetch) {
  const response = await fetcher(url, { ...init, redirect: 'manual', credentials: 'omit', cache: 'no-store',
    signal: AbortSignal.timeout(8000) });
  try {
    if (!response.ok) throw new ProviderError(response.status === 429 ? 'rate_limited' : 'upstream_error');
    if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') throw invalid();
    const bytes = await readBoundedBody(response, 32 * 1024);
    if (!bytes) throw new ProviderError('response_too_large');
    return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } finally {
    if (!response.body?.locked) await response.body?.cancel().catch(() => {});
  }
}

function includes(value: unknown, member: string) {
  return Array.isArray(value) && value.includes(member);
}

async function discover(fetcher: typeof fetch) {
  const protectedResource = await json(resource + '/.well-known/oauth-protected-resource', {}, fetcher);
  if (protectedResource.resource !== resource || !includes(protectedResource.authorization_servers, birdIssuer)) throw invalid();
  const issuer = await json(birdIssuer + '/.well-known/oauth-authorization-server', {}, fetcher);
  if (issuer.issuer !== birdIssuer || issuer.authorization_endpoint !== authorize ||
      issuer.token_endpoint !== tokenEndpoint || issuer.registration_endpoint !== register || issuer.revocation_endpoint !== revoke ||
      issuer.authorization_response_iss_parameter_supported !== true || !includes(issuer.scopes_supported, scope) ||
      !includes(issuer.code_challenge_methods_supported, 'S256') || !includes(issuer.grant_types_supported, 'authorization_code') ||
      !includes(issuer.grant_types_supported, 'refresh_token') || !includes(issuer.token_endpoint_auth_methods_supported, 'none') ||
      !includes(issuer.revocation_endpoint_auth_methods_supported, 'none')) throw invalid();
}

async function registerClient(uri: string, fetcher: typeof fetch) {
  const data = await json(register, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({client_name: 'FinOpsDeck', redirect_uris: [uri], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope})
  }, fetcher);
  if (!oauthToken(data.client_id) || data.client_secret !== undefined ||
      (data.token_endpoint_auth_method !== undefined && data.token_endpoint_auth_method !== 'none') ||
      (data.redirect_uris !== undefined && (!Array.isArray(data.redirect_uris) ||
        data.redirect_uris.length !== 1 || data.redirect_uris[0] !== uri))) throw invalid();
  return {clientId: data.client_id};
}

export async function beginBird(env: Env, session: unknown, origin: string, label: string,
  reconnectId?: string, fetcher: typeof fetch = fetch) {
  const params = await beginOAuthAttempt(provider, env, session, origin, label, reconnectId, async (uri) => {
    await discover(fetcher);
    return registeredClient(env, uri, () => registerClient(uri, fetcher));
  });
  const location = new URL(authorize);
  location.search = new URLSearchParams({...params, scope}).toString();
  return location.href;
}

export async function revokeBird(values: Values, fetcher: typeof fetch = fetch) {
  if (values.transport !== 'bird-oauth' || !oauthToken(values.clientId)) return false;
  const token = values.refreshToken ?? values.accessToken;
  if (!oauthToken(token)) return false;
  try {
    const res = await fetcher(revoke, {method: 'POST', redirect: 'manual', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.timeout(8000), body: new URLSearchParams({client_id: values.clientId, token,
        token_type_hint: values.refreshToken ? 'refresh_token' : 'access_token'})});
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

function tokenRegion(access: unknown): BirdRegion | null {
  if (!oauthToken(access)) return null;
  if (access.startsWith('bt_us1_') && access.length > 7) return 'us1';
  if (access.startsWith('bt_eu1_') && access.length > 7) return 'eu1';
  return null;
}

async function exchange(clientId: string, params: Values, fetcher: typeof fetch, expectedRegion?: string) {
  const data = await json(tokenEndpoint, {method: 'POST', body: new URLSearchParams({...params, client_id: clientId})}, fetcher);
  const region = tokenRegion(data.access_token);
  // RFC 6749 allows omission of scope when the issued grant matches the request.
  if (!region || (expectedRegion && region !== expectedRegion) || !oauthToken(data.access_token) ||
      !oauthToken(data.refresh_token) || data.refresh_token === params.refresh_token ||
      typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer' ||
      (data.scope !== undefined && data.scope !== scope) || typeof data.expires_in !== 'number' ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 || !Number.isSafeInteger(Date.now() + data.expires_in * 1000)) {
    if (oauthToken(data.refresh_token) || oauthToken(data.access_token))
      await revokeBird({transport: 'bird-oauth', clientId,
        ...(oauthToken(data.refresh_token) ? {refreshToken: data.refresh_token} : {accessToken: String(data.access_token)})}, fetcher);
    throw invalid();
  }
  return {transport: 'bird-oauth', region, clientId, accessToken: data.access_token, refreshToken: data.refresh_token,
    expiresAt: String(Date.now() + data.expires_in * 1000)};
}

export async function finishBird(env: Env, session: unknown, callback: URL, fetcher: typeof fetch = fetch) {
  const result = await consumeOAuthAttempt(provider, env, session, callback, true);
  if (!result) return null;
  const grant = await exchange(result.clientId, result.params, fetcher);
  try {
    const {walletIds} = await readBirdWallets(walletManifest, grant.region, grant.accessToken, new Date().toISOString(), fetcher, () => new Date().toISOString());
    // Bird's billing scope exposes stable wallet IDs, but no organization ID. Keep one
    // wallet as the anchor so reconnecting a different organization cannot mix its history.
    const authorizedWallet = walletIds.find(id => !result.expectedAccount || grant.region + '/' + id === result.expectedAccount);
    if (!authorizedWallet) throw invalid();
    const account = grant.region + '/' + authorizedWallet;
    return await saveOAuthGrant(env, provider, result.attempt, {...grant, account});
  } catch (error) {
    await revokeBird(grant, fetcher);
    throw error;
  }
}

async function refreshBird(env: Env, id: string, encrypted: string, values: Values, fetcher: typeof fetch) {
  return rotateOAuthGrant(env, id, encrypted, async () => {
    if (!oauthToken(values.refreshToken) || !oauthToken(values.clientId) || !values.account ||
        !values.region || values.region !== tokenRegion(values.accessToken)) throw invalid();
    const rotated = await exchange(values.clientId, {grant_type: 'refresh_token', refresh_token: values.refreshToken},
      fetcher, values.region);
    return {...rotated, account: values.account};
  }, rotated => revokeBird(rotated, fetcher));
}

async function collect(values: Values, asOf: string, fetcher: typeof fetch, receivedAt?: () => string): Promise<CollectionPage> {
  const region = tokenRegion(values.accessToken);
  if (!region || !values.accessToken || region !== values.region || values.transport !== 'bird-oauth') throw invalid();
  try {
    const {walletIds, ...page} = await readBirdWallets(walletManifest, region, values.accessToken, asOf, fetcher, receivedAt);
    if (!walletIds.some(id => region + '/' + id === values.account)) throw denied();
    return page;
  } catch (error) {
    if (!(error instanceof ProviderError) || error.sources) throw error;
    throw new ProviderError(error.code, error.retryAt, error.httpStatus,
      [{id: 'bird-wallets', status: 'unavailable', error: error.code}]);
  }
}

export async function collectBirdOAuth(env: Env, id: string, encrypted: string, values: Values,
  asOf: string, fetcher: typeof fetch = fetch, receivedAt?: () => string) {
  const expired = Number(values.expiresAt) <= Date.now() + 60_000;
  if (!expired) {
    try {
      return await collect(values, asOf, fetcher, receivedAt);
    } catch (error) {
      if (!(error instanceof ProviderError) || error.code !== 'unauthorized') throw error;
      if (error.httpStatus !== 401) throw denied();
    }
  }
  try {
    const grant = await refreshBird(env, id, encrypted, values, fetcher);
    return await collect(grant, asOf, fetcher, receivedAt);
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'unauthorized') throw denied();
    throw error;
  }
}
