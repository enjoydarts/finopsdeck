import {
  createProviderHttp, decimal, JsonNumber, object, parseLosslessJson, ProviderError, rateLimitError
} from '../../../../../packages/plugin-sdk/src/index.ts';
import { balance } from '../../../../../packages/providers/firecrawl/data.ts';
import { findProvider, syncProviderPage } from '../../../../../packages/providers/src/index.ts';
import {
  beginOAuthAttempt, consumeOAuthAttempt, oauthToken, OAuthTokenThrottled, ReauthorizationRequired,
  registeredClient, rotateOAuthGrant, saveOAuthGrant
} from './outbound-oauth-store.ts';
import { readBoundedBody } from './request-body.ts';

export const firecrawlIssuer = 'https://www.firecrawl.dev';
const resource = 'https://api.firecrawl.dev/';
const authorizer = '/api/oauth/authorize';
const access = '/api/oauth/token';
const registration = '/api/oauth/register';
const revocation = '/api/oauth/revoke';
const discovery = '/.well-known/oauth-authorization-server';
const scopes = ['firecrawl:global', 'offline_access'];
const provider = { id: 'firecrawl', issuer: firecrawlIssuer, name: 'Firecrawl' } as const;
const transport = 'firecrawl-oauth';
const invalid = () => new ProviderError('invalid_response');
type Values = Record<string, string>;
type Route = typeof access | typeof registration | typeof revocation | typeof discovery;

async function request(route: Route, init: RequestInit, fetcher: typeof fetch) {
  try {
    return await fetcher(firecrawlIssuer + route, {
      ...init, redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(8_000)
    });
  } catch {
    throw new ProviderError('upstream_error');
  }
}

async function document(route: Exclude<Route, typeof revocation>, init: RequestInit, fetcher: typeof fetch) {
  const response = await request(route, init, fetcher);
  if (!(response.status === 200 || (route === registration && response.status === 201))) {
    await response.body?.cancel();
    if (response.status === 429) {
      const throttled = rateLimitError(response);
      if (route === access) throw new OAuthTokenThrottled(throttled.retryAt);
      throw throttled;
    }
    throw new ProviderError('upstream_error', undefined, response.status);
  }
  if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
    await response.body?.cancel();
    throw invalid();
  }
  const bytes = await readBoundedBody(response, 32 * 1024).catch(() => {
    throw new ProviderError('upstream_error');
  });
  if (!bytes) throw new ProviderError('response_too_large');
  try {
    return object(parseLosslessJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { rejectDuplicateKeys: true }));
  } catch {
    throw invalid();
  }
}

const includes = (value: unknown, member: string) => Array.isArray(value) && value.includes(member);
async function discover(fetcher: typeof fetch) {
  const metadata = await document(discovery, { method: 'GET' }, fetcher);
  if (metadata.issuer !== firecrawlIssuer || metadata.resource !== resource ||
    metadata.authorization_endpoint !== firecrawlIssuer + authorizer ||
    metadata.registration_endpoint !== firecrawlIssuer + registration ||
    metadata.token_endpoint !== firecrawlIssuer + access ||
    metadata.revocation_endpoint !== firecrawlIssuer + revocation ||
    !includes(metadata.bearer_methods_supported, 'header') ||
    !includes(metadata.response_types_supported, 'code') ||
    !includes(metadata.token_endpoint_auth_methods_supported, 'none') ||
    !includes(metadata.revocation_endpoint_auth_methods_supported, 'none') ||
    !includes(metadata.grant_types_supported, 'authorization_code') ||
    !includes(metadata.grant_types_supported, 'refresh_token') ||
    !includes(metadata.code_challenge_methods_supported, 'S256') ||
    !scopes.every((scope) => includes(metadata.scopes_supported, scope))) throw invalid();
}

async function register(redirectUri: string, fetcher: typeof fetch) {
  const client = await document(registration, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'FinOpsDeck', redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none'
    })
  }, fetcher);
  if (!oauthToken(client.client_id) || Object.hasOwn(client, 'error') || client.client_secret !== undefined ||
    client.token_endpoint_auth_method !== 'none' || !Array.isArray(client.redirect_uris) ||
    client.redirect_uris.length !== 1 || client.redirect_uris[0] !== redirectUri)
    throw invalid();
  return { clientId: client.client_id };
}

export async function beginFirecrawlOAuth(env: Env, session: unknown, origin: string, label: string,
  reconnectId?: string, fetcher: typeof fetch = fetch) {
  const params = await beginOAuthAttempt(provider, env, session, origin, label, reconnectId, async (redirectUri) => {
    await discover(fetcher);
    return registeredClient(env, redirectUri, () => register(redirectUri, fetcher));
  });
  return firecrawlIssuer + authorizer + '?' + new URLSearchParams({ ...params, scope: scopes.join(' '), resource });
}

const bearer = (value: unknown): value is string => oauthToken(value) && value.startsWith('fco_') && value.length > 4;
const refresh = (value: unknown): value is string => oauthToken(value) && value.startsWith('fcr_') && value.length > 4;
const teamPattern = /^[A-Za-z0-9_-]{1,128}$/;

export async function revokeFirecrawlOAuth(values: Values, fetcher: typeof fetch = fetch) {
  const token = refresh(values.refreshToken) ? values.refreshToken : bearer(values.accessToken) ? values.accessToken : null;
  if (values.transport !== transport || !token) return false;
  try {
    const response = await request(revocation, { method: 'POST', body: new URLSearchParams({ token }) }, fetcher);
    await response.body?.cancel();
    return response.status === 200 && refresh(token);
  } catch {
    return false;
  }
}

async function exchange(clientId: string, params: Values, fetcher: typeof fetch, expected?: string) {
  if (!oauthToken(clientId)) throw invalid();
  const reply = await document(access, {
    method: 'POST', body: new URLSearchParams({
      ...params, client_id: clientId, ...(params.grant_type === 'authorization_code' ? {resource} : {})
    })
  }, fetcher);
  const { access_token: accessToken, refresh_token: refreshToken, team_id: team } = reply;
  try {
    if (!(reply.expires_in instanceof JsonNumber)) throw invalid();
    const expires = Number(decimal(reply.expires_in, true));
    const granted = typeof reply.scope === 'string' ? reply.scope.split(' ') : [];
    if (Object.hasOwn(reply, 'error') || !bearer(accessToken) || !refresh(refreshToken) ||
      typeof reply.token_type !== 'string' || reply.token_type.toLowerCase() !== 'bearer' ||
      !Number.isSafeInteger(expires) || expires <= 0 || expires > 3600 || refreshToken === params.refresh_token ||
      granted.length !== scopes.length || !scopes.every((scope) => granted.includes(scope)) ||
      (reply.resource !== undefined && reply.resource !== resource) ||
      (reply.audience !== undefined && reply.audience !== resource) ||
      typeof team !== 'string' || !teamPattern.test(team)) throw invalid();
    const account = 'team:' + team;
    if (expected !== undefined && account !== expected) throw invalid();
    return { transport, account, clientId, accessToken, refreshToken, expiresAt: String(Date.now() + expires * 1000) };
  } catch {
    await revokeFirecrawlOAuth({
      transport, refreshToken: refresh(refreshToken) ? refreshToken : '', accessToken: bearer(accessToken) ? accessToken : ''
    }, fetcher);
    throw invalid();
  }
}

export async function finishFirecrawlOAuth(env: Env, session: unknown, callback: URL, fetcher: typeof fetch = fetch) {
  const result = await consumeOAuthAttempt(provider, env, session, callback, false);
  if (!result) return null;
  const grant = await exchange(result.clientId, result.params, fetcher, result.expectedAccount);
  try {
    const manifest = findProvider('firecrawl');
    if (!manifest) throw new ProviderError('invalid_manifest');
    const report = await createProviderHttp(manifest, { auth: 'firecrawl-report-read', path: '/v2/team/credit-usage' },
      { apiKey: grant.accessToken }, fetcher).get();
    if (!balance(report, 'credits', new Date().toISOString()).some(([key]) => key === 'remaining_credits')) throw invalid();
    let previousGrantRevocationFailed = result.expectedAccount !== undefined;
    const id = await saveOAuthGrant(env, provider, result.attempt, grant, async (replaced) => {
      const revoked = replaced.refreshToken === grant.refreshToken || await revokeFirecrawlOAuth(replaced, fetcher);
      previousGrantRevocationFailed = !revoked;
      return revoked;
    });
    return { id, previousGrantRevocationFailed };
  } catch (error) {
    await revokeFirecrawlOAuth(grant, fetcher);
    throw error;
  }
}

export async function collectFirecrawlOAuth(env: Env, id: string, encrypted: string, values: Values, asOf: string,
  fetcher: typeof fetch = fetch, receivedAt?: () => string, date?: string, cursor?: string) {
  if (cursor !== undefined) throw new ProviderError('unsupported_cursor');
  if (values.transport !== transport || !bearer(values.accessToken) || !refresh(values.refreshToken) ||
    !oauthToken(values.clientId) || !/^team:[A-Za-z0-9_-]{1,128}$/.test(values.account ?? '') ||
    !/^\d{13}$/.test(values.expiresAt ?? '')) throw new ReauthorizationRequired();
  const rotate = () => rotateOAuthGrant(env, id, encrypted, () => exchange(values.clientId!, {
    grant_type: 'refresh_token', refresh_token: values.refreshToken!
  }, fetcher, values.account), (rotated) => revokeFirecrawlOAuth(rotated, fetcher));
  const collect = (apiKey: string) => syncProviderPage('firecrawl', { apiKey },
    date === undefined ? { kind: 'snapshot', observedAt: asOf, receivedAt } :
      { kind: 'history', date, observedAt: asOf, receivedAt }, fetcher);

  const expiring = Number(values.expiresAt) <= Date.now() + 60_000;
  const grant = expiring ? await rotate() : values;
  try {
    return await collect(grant.accessToken!);
  } catch (error) {
    if (!(error instanceof ProviderError) || error.code !== 'unauthorized') throw error;
    if (expiring || error.httpStatus !== 401) throw new ReauthorizationRequired(error.sources);
  }
  const renewed = await rotate();
  try {
    return await collect(renewed.accessToken);
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'unauthorized') throw new ReauthorizationRequired(error.sources);
    throw error;
  }
}
