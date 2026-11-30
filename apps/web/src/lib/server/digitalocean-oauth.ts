import {
  createToken,
  decryptCredentials,
  digestToken,
  encryptCredentials,
  isToken
} from '../../../../../packages/core/src/security.ts';
import { ProviderError, object, type CollectionSource } from '../../../../../packages/plugin-sdk/src/index.ts';
import { connectionLimit } from './connection-limit.ts';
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

const callbackPath = '/oauth/callback/digitalocean';
const invalid = () => new ProviderError('invalid_response');
export class ReauthorizationRequired extends ProviderError {
  constructor(sources?: readonly CollectionSource[]) {
    super('unauthorized', undefined, undefined, sources);
  }
}
type Values = Record<string, string>;

function includes(value: unknown, member: string) {
  return Array.isArray(value) && value.includes(member);
}
function token(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/.test(value);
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

async function registration(env: Env, redirectUri: string, fetcher: typeof fetch): Promise<string> {
  const db = env.DB;
  const context = 'oauth-client:' + redirectUri;
  const stored = await db
    .prepare('SELECT encrypted FROM outbound_oauth_clients WHERE redirect_uri=?')
    .bind(redirectUri)
    .first<string>('encrypted');
  if (stored) return (await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, context, stored)).clientId!;
  const owner = createToken();
  const claim = await db
    .prepare(
      `INSERT INTO outbound_oauth_clients(redirect_uri,owner,lease_until) VALUES(?,?,?)
    ON CONFLICT(redirect_uri) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until
    WHERE encrypted IS NULL AND lease_until<=?`
    )
    .bind(redirectUri, owner, Date.now() + 60_000, Date.now())
    .run();
  if (!claim.meta.changes) throw new ProviderError('rate_limited');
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
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, context, {
    clientId: reg.client_id,
    registrationToken: reg.registration_access_token,
    registrationUri: reg.registration_client_uri
  });
  const saved = await db
    .prepare('UPDATE outbound_oauth_clients SET encrypted=?, lease_until=0 WHERE redirect_uri=? AND owner=?')
    .bind(encrypted, redirectUri, owner)
    .run();
  if (!saved.meta.changes) throw invalid();
  return reg.client_id;
}

export async function beginDigitalOcean(
  env: Env,
  session: unknown,
  origin: string,
  label: string,
  reconnectId?: string,
  fetcher: typeof fetch = fetch
) {
  if (!isToken(session) || label.length > 80) throw invalid();
  const canonical = await env.DB.prepare('SELECT canonical_origin FROM admin WHERE id=1').first<string>(
    'canonical_origin'
  );
  if (
    !canonical ||
    origin !== canonical ||
    !(new URL(canonical).protocol === 'https:' || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(canonical))
  )
    throw invalid();
  const redirectUri = canonical + callbackPath;
  const connectionId = reconnectId ?? crypto.randomUUID();
  const current = reconnectId
    ? await env.DB.prepare(
        `SELECT c.generation, k.encrypted FROM connections c JOIN outbound_oauth_grants g ON g.connection_id=c.id
    JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='digitalocean'`
      )
        .bind(reconnectId)
        .first<{ generation: number; encrypted: string }>()
    : null;
  if (reconnectId && !current) throw invalid();
  const expectedAccount = current
    ? (await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, connectionId, current.encrypted)).account
    : undefined;
  if (reconnectId && !expectedAccount) throw invalid();
  await discover(fetcher);
  const clientId = await registration(env, redirectUri, fetcher);
  const verifier = createToken();
  const state = createToken();
  const stateHash = await digestToken(state);
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, 'oauth-state:' + stateHash, {
    verifier,
    clientId,
    ...(expectedAccount ? { expectedAccount } : {})
  });
  const now = Date.now();
  const [, saved] = await env.DB.batch([
    env.DB.prepare('DELETE FROM outbound_oauth_attempts WHERE expires_at<=?').bind(now),
    env.DB.prepare(
      `INSERT INTO outbound_oauth_attempts(state_hash,session_hash,connection_id,expected_generation,label,issuer,redirect_uri,encrypted,expires_at)
      SELECT ?,token_hash,?,?,?,?,?,?,? FROM sessions WHERE token_hash=? AND expires_at>? AND (SELECT COUNT(*) FROM outbound_oauth_attempts)<16
      ON CONFLICT(session_hash,connection_id) DO UPDATE SET state_hash=excluded.state_hash, expected_generation=excluded.expected_generation,
      encrypted=excluded.encrypted, expires_at=excluded.expires_at`
    ).bind(
      stateHash,
      connectionId,
      current?.generation ?? null,
      label.trim() || 'DigitalOcean',
      issuer,
      redirectUri,
      encrypted,
      now + 600_000,
      await digestToken(session),
      now
    )
  ]);
  if (!saved?.meta.changes) throw new ProviderError('rate_limited');
  const authorize = new URL(authorizeEndpoint);
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope,
    resource,
    state,
    code_challenge: await digestToken(verifier),
    code_challenge_method: 'S256'
  }).toString();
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

interface Attempt {
  connection_id: string;
  expected_generation: number | null;
  label: string;
  encrypted: string;
}
export async function finishDigitalOcean(
  env: Env,
  session: unknown,
  callback: URL,
  fetcher: typeof fetch = fetch
): Promise<string | null> {
  const params = callback.searchParams;
  const state = params.get('state');
  if (
    !isToken(session) ||
    !isToken(state) ||
    callback.pathname !== callbackPath ||
    ['state', 'iss', 'code', 'error'].some((key) => params.getAll(key).length > 1) ||
    (params.has('iss') && params.get('iss') !== issuer)
  )
    throw invalid();
  const stateHash = await digestToken(state);
  const now = Date.now();
  const attempt = await env.DB.prepare(
    `DELETE FROM outbound_oauth_attempts WHERE state_hash=? AND session_hash=?
    AND expires_at>? AND issuer=? AND redirect_uri=? RETURNING connection_id,expected_generation,label,encrypted`
  )
    .bind(stateHash, await digestToken(session), now, issuer, callback.origin + callback.pathname)
    .first<Attempt>();
  if (!attempt) throw invalid();
  if (params.has('error')) return null;
  const code = params.get('code');
  if (!token(code)) throw invalid();
  const { verifier, clientId, expectedAccount } = await decryptCredentials(
    env.DATA_ENCRYPTION_KEY_V1,
    'oauth-state:' + stateHash,
    attempt.encrypted
  );
  if (!isToken(verifier) || !clientId) throw invalid();
  const values = await exchange(
    clientId,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: callback.origin + callback.pathname,
      code_verifier: verifier
    },
    fetcher,
    expectedAccount
  );
  const id = attempt.connection_id;
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, values);
  const db = env.DB;
  const generation = attempt.expected_generation;
  const create = generation === null;
  const [saved] = await db.batch(
    create
      ? [
          db
            .prepare(
              `INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      SELECT ?, 'digitalocean',?,'pending',?,? WHERE (SELECT COUNT(*) FROM connections) < ?`
            )
            .bind(id, attempt.label, new Date(now).toISOString(), now, connectionLimit),
          db.prepare('INSERT INTO credentials SELECT id,? FROM connections WHERE id=?').bind(encrypted, id),
          db
            .prepare('INSERT INTO outbound_oauth_grants(connection_id) SELECT id FROM connections WHERE id=?')
            .bind(id)
        ]
      : [
          db
            .prepare(
              `UPDATE credentials SET encrypted=? WHERE connection_id=? AND EXISTS
      (SELECT 1 FROM connections WHERE id=? AND generation=?)`
            )
            .bind(encrypted, id, id, generation),
          db
            .prepare(
              `UPDATE outbound_oauth_grants SET version=version+1,refresh_owner=NULL,refresh_until=NULL,reauthorize=0
      WHERE connection_id=? AND EXISTS(SELECT 1 FROM credentials WHERE connection_id=? AND encrypted=?)`
            )
            .bind(id, id, encrypted),
          db
            .prepare(
              `UPDATE connections SET generation=generation+1,status='pending',last_error=NULL,due_at=?,lease_token=NULL,lease_until=NULL,processing_until=NULL
      WHERE id=? AND generation=?`
            )
            .bind(now, id, generation)
        ]
  );
  if (!saved?.meta.changes) {
    await revokeDigitalOcean(values, fetcher);
    throw invalid();
  }
  return id;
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
  const db = env.DB;
  const owner = createToken();
  // A crashed rotation must never re-send a one-use refresh token.
  const claim = await db
    .prepare(
      `UPDATE outbound_oauth_grants SET refresh_owner=?,refresh_until=?
    WHERE connection_id=? AND reauthorize=0 AND refresh_owner IS NULL
    AND EXISTS(SELECT 1 FROM credentials WHERE connection_id=? AND encrypted=?) RETURNING version`
    )
    .bind(owner, Date.now() + 30_000, id, id, previous)
    .first<{ version: number }>();
  if (!claim) {
    const grant = await db
      .prepare('SELECT reauthorize,refresh_until FROM outbound_oauth_grants WHERE connection_id=?')
      .bind(id)
      .first<{ reauthorize: number; refresh_until: number | null }>();
    if (grant?.reauthorize || (grant?.refresh_until && grant.refresh_until <= Date.now()))
      throw new ReauthorizationRequired();
    throw new ProviderError('upstream_error');
  }
  let rotated;
  try {
    rotated = await exchange(
      values.clientId!,
      { grant_type: 'refresh_token', refresh_token: values.refreshToken! },
      fetcher,
      values.account
    );
  } catch {
    await db
      .prepare('UPDATE outbound_oauth_grants SET reauthorize=1 WHERE connection_id=? AND refresh_owner=?')
      .bind(id, owner)
      .run();
    throw new ReauthorizationRequired();
  }
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, rotated);
  const [saved] = await db.batch([
    db
      .prepare(
        `UPDATE credentials SET encrypted=? WHERE connection_id=? AND encrypted=? AND EXISTS
      (SELECT 1 FROM outbound_oauth_grants WHERE connection_id=? AND refresh_owner=? AND version=?)`
      )
      .bind(encrypted, id, previous, id, owner, claim.version),
    db
      .prepare(
        `UPDATE outbound_oauth_grants SET version=version+1, refresh_owner=NULL, refresh_until=NULL
      WHERE connection_id=? AND refresh_owner=? AND version=?`
      )
      .bind(id, owner, claim.version)
  ]);
  if (!saved?.meta.changes) {
    await revokeDigitalOcean(rotated, fetcher);
    throw new ProviderError('upstream_error');
  }
  return rotated;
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
