import { ProviderError, object } from '../../../../../packages/plugin-sdk/src/index.ts';
import {
  beginOAuthAttempt, consumeOAuthAttempt, saveOAuthGrant, rotateOAuthGrant, registeredClient,
  oauthToken as token, ReauthorizationRequired
} from './outbound-oauth-store.ts';
export { ReauthorizationRequired } from './outbound-oauth-store.ts';
import {
  authorizeEndpoint,
  issuer,
  issuerMetadata,
  oauthJson,
  providerFetch,
  registrationEndpoint,
  resource,
  resourceMetadata,
  revokeEndpoint,
  scope,
  tokenEndpoint
} from './digitalocean-http.ts';
import { digitalOceanBalance, McpAccessDenied } from './digitalocean-mcp.ts';

const provider = { id: 'digitalocean', issuer, name: 'DigitalOcean' } as const;
const invalid = () => new ProviderError('invalid_response');
type Values = Record<string, string>;

function includes(value: unknown, member: string) {
  return Array.isArray(value) && value.includes(member);
}
async function discover(fetcher: typeof fetch) {
  const protectedResource = await oauthJson(resourceMetadata, {}, fetcher);
  if (
    protectedResource.resource !== resource ||
    !includes(protectedResource.authorization_servers, issuer) ||
    !includes(protectedResource.scopes_supported, scope)
  )
    throw invalid();
  const auth = await oauthJson(issuerMetadata, {}, fetcher);
  if (
    auth.issuer !== issuer ||
    auth.authorization_endpoint !== authorizeEndpoint ||
    auth.token_endpoint !== tokenEndpoint ||
    auth.registration_endpoint !== registrationEndpoint ||
    !includes(auth.code_challenge_methods_supported, 'S256') ||
    !includes(auth.token_endpoint_auth_methods_supported, 'none') ||
    !includes(auth.grant_types_supported, 'refresh_token') ||
    !includes(auth.grant_types_supported, 'authorization_code')
  )
    throw invalid();
}

async function register(redirectUri: string, fetcher: typeof fetch) {
  const reg = await oauthJson(
    registrationEndpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'FinOpsDeck',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code']
      })
    },
    fetcher
  );
  if (
    !token(reg.client_id) ||
    reg.token_endpoint_auth_method !== 'none' ||
    !Array.isArray(reg.redirect_uris) ||
    reg.redirect_uris.length !== 1 ||
    reg.redirect_uris[0] !== redirectUri ||
    reg.client_secret !== undefined ||
    !token(reg.registration_access_token) ||
    reg.registration_client_uri !== registrationEndpoint + '/' + encodeURIComponent(reg.client_id)
  )
    throw invalid();
  return { clientId: reg.client_id, registrationToken: reg.registration_access_token,
    registrationUri: reg.registration_client_uri };
}

export async function beginDigitalOcean(
  env: Env,
  session: unknown,
  origin: string,
  label: string,
  reconnectId?: string,
  fetcher: typeof fetch = fetch
) {
  const params = await beginOAuthAttempt(provider, env, session, origin, label, reconnectId, async (uri) => {
    await discover(fetcher);
    return registeredClient(env, uri, () => register(uri, fetcher));
  });
  const authorize = new URL(authorizeEndpoint);
  authorize.search = new URLSearchParams({ ...params, scope, resource }).toString();
  return authorize.href;
}

async function exchange(
  clientId: string,
  params: Record<string, string>,
  fetcher: typeof fetch,
  expectedAccount?: string
) {
  const grant = await oauthJson(
    tokenEndpoint,
    { method: 'POST', body: new URLSearchParams({ ...params, resource, client_id: clientId }) },
    fetcher
  );
  const info = object(grant.info);
  const accountId = info.team_uuid ?? info.uuid;
  const account =
    typeof accountId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(accountId)
      ? (info.team_uuid ? 'team:' : 'user:') + accountId.toLowerCase()
      : null;
  if (
    !account ||
    (expectedAccount !== undefined && account !== expectedAccount) ||
    !token(grant.access_token) ||
    !token(grant.refresh_token) ||
    typeof grant.token_type !== 'string' ||
    grant.token_type.toLowerCase() !== 'bearer' ||
    grant.scope !== scope ||
    (grant.resource !== undefined && grant.resource !== resource) ||
    (grant.audience !== undefined && grant.audience !== resource) ||
    typeof grant.expires_in !== 'number' ||
    !Number.isSafeInteger(grant.expires_in) ||
    grant.expires_in <= 0 ||
    grant.expires_in > 31 * 86400
  ) {
    if (token(grant.access_token))
      await revokeDigitalOcean({ transport: 'digitalocean-mcp', accessToken: grant.access_token }, fetcher);
    throw invalid();
  }
  return {
    account,
    transport: 'digitalocean-mcp',
    clientId,
    accessToken: grant.access_token,
    refreshToken: grant.refresh_token,
    expiresAt: String(Date.now() + grant.expires_in * 1000)
  };
}

export async function finishDigitalOcean(
  env: Env,
  session: unknown,
  callback: URL,
  fetcher: typeof fetch = fetch
): Promise<string | null> {
  const result = await consumeOAuthAttempt(provider, env, session, callback, false);
  if (!result) return null;
  const values = await exchange(result.clientId, result.params, fetcher, result.expectedAccount);
  try {
    return await saveOAuthGrant(env, provider, result.attempt, values);
  } catch (error) {
    await revokeDigitalOcean(values, fetcher);
    throw error;
  }
}

export async function revokeDigitalOcean(values: Values, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (values.transport !== 'digitalocean-mcp' || !token(values.accessToken)) return false;
  try {
    const res = await providerFetch(
      revokeEndpoint,
      {
        method: 'POST',
        headers: { authorization: 'Bearer ' + values.accessToken },
        body: new URLSearchParams({ token: values.accessToken })
      },
      fetcher
    );
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

export async function refreshDigitalOcean(
  env: Env,
  id: string,
  previous: string,
  values: Values,
  fetcher: typeof fetch = fetch
) {
  return rotateOAuthGrant(env, id, previous, () =>
    exchange(values.clientId!, { grant_type: 'refresh_token', refresh_token: values.refreshToken! }, fetcher, values.account),
    (rotated) => revokeDigitalOcean(rotated, fetcher));
}

export async function collectDigitalOceanOAuth(
  env: Env,
  id: string,
  encrypted: string,
  values: Values,
  asOf: string,
  fetcher: typeof fetch = fetch,
  receivedAt?: () => string
) {
  const expired = Number(values.expiresAt) <= Date.now() + 60_000;
  let grant = expired ? await refreshDigitalOcean(env, id, encrypted, values, fetcher) : values;
  try {
    return await digitalOceanBalance(grant.accessToken!, asOf, fetcher, receivedAt);
  } catch (error) {
    if (!(error instanceof McpAccessDenied)) throw error;
    if (error.status !== 401 || expired) throw new ReauthorizationRequired();
  }
  grant = await refreshDigitalOcean(env, id, encrypted, grant, fetcher);
  try {
    return await digitalOceanBalance(grant.accessToken!, asOf, fetcher, receivedAt);
  } catch (error) {
    if (error instanceof McpAccessDenied) throw new ReauthorizationRequired();
    throw error;
  }
}
