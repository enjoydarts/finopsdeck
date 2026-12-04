import {
  createToken,
  decryptCredentials,
  digestToken,
  encryptCredentials,
  isToken
} from '../../../../../packages/core/src/security.ts';
import { ProviderError, type CollectionSource } from '../../../../../packages/plugin-sdk/src/index.ts';
import { connectionLimit } from './connection-limit.ts';
const invalid = () => new ProviderError('invalid_response');
export class ReauthorizationRequired extends ProviderError {
  constructor(sources?: readonly CollectionSource[]) {
    super('unauthorized', undefined, undefined, sources);
  }
}
/** The token endpoint gave an explicit throttling response before a new grant was accepted. */
export class OAuthTokenThrottled extends ProviderError {
  constructor(retryAt?:number) {
    super('rate_limited',retryAt,429);
  }
}
type Values = Record<string, string>;
const statementTime = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

interface OAuthOwnerSession {
  session_hash: string;
  owner_id: string;
  owner_epoch: number;
  origin: string;
}

interface ConnectionTarget {
  connection_id: string;
  expected_generation: number | null;
  label: string;
}

type Attempt = ConnectionTarget & OAuthOwnerSession;

const activeOwnerSession = `FROM outbound_oauth_owner_sessions
  WHERE token_hash=? AND owner_id=? AND owner_epoch=? AND origin=? AND expires_at>${statementTime}`;

function ownerSessionParameters(owner: OAuthOwnerSession) {
  return [owner.session_hash,owner.owner_id,owner.owner_epoch,owner.origin] as const;
}

export async function findOAuthOwnerSession(db: D1Database, session: unknown, origin: string) {
  if (!isToken(session)) throw invalid();
  const owner = await db.prepare(`SELECT token_hash AS session_hash,owner_id,owner_epoch,origin
    FROM outbound_oauth_owner_sessions WHERE token_hash=? AND origin=? AND expires_at>${statementTime} LIMIT 1`)
    .bind(await digestToken(session),origin).first<OAuthOwnerSession>();
  if (!owner) throw invalid();
  return owner;
}

export async function savePendingOAuthAttempt(env: Env, attempt: Attempt,
  issuer: string, callbackPath: string, values: Values, replace = true) {
  const state = createToken();
  const stateHash = await digestToken(state);
  const redirectUri = attempt.origin + callbackPath;
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1,'oauth-state:'+stateHash,values);
  const db = env.DB;
  const [, saved] = await db.batch([
    db.prepare(`DELETE FROM outbound_oauth_attempts WHERE expires_at<=${statementTime}`),
    db.prepare(`INSERT INTO outbound_oauth_attempts
        (state_hash,session_hash,connection_id,expected_generation,label,issuer,redirect_uri,encrypted,expires_at,owner_id,owner_epoch)
      SELECT ?,token_hash,?,?,?,?,?,?,${statementTime}+600000,owner_id,owner_epoch ${activeOwnerSession}
      AND (SELECT COUNT(*) FROM outbound_oauth_attempts)<16
      ON CONFLICT(session_hash,connection_id) DO UPDATE SET state_hash=excluded.state_hash,
        expected_generation=excluded.expected_generation,label=excluded.label,issuer=excluded.issuer,
        redirect_uri=excluded.redirect_uri,encrypted=excluded.encrypted,expires_at=excluded.expires_at,
        owner_id=excluded.owner_id,owner_epoch=excluded.owner_epoch WHERE ?`)
      .bind(stateHash,attempt.connection_id,attempt.expected_generation,attempt.label,issuer,redirectUri,encrypted,
        ...ownerSessionParameters(attempt),replace ? 1 : 0)
  ]);
  if (!saved?.meta.changes) throw new ProviderError('rate_limited');
  return state;
}

export async function consumePendingOAuthAttempt(env: Env, session: string, state: string, callback: URL, issuer: string) {
  const stateHash = await digestToken(state);
  const attempt = await env.DB.prepare(`DELETE FROM outbound_oauth_attempts AS attempt
    WHERE state_hash=? AND session_hash=? AND issuer=? AND redirect_uri=? AND expires_at>${statementTime}
    AND EXISTS(SELECT 1 FROM outbound_oauth_owner_sessions s WHERE s.token_hash=attempt.session_hash
      AND s.owner_id=attempt.owner_id AND s.owner_epoch=attempt.owner_epoch AND s.origin=? AND s.expires_at>${statementTime})
    RETURNING session_hash,owner_id,owner_epoch,connection_id,expected_generation,label,encrypted`)
    .bind(stateHash,await digestToken(session),issuer,callback.origin+callback.pathname,callback.origin)
    .first<Omit<Attempt,'origin'> & {encrypted:string}>();
  if (!attempt) throw invalid();
  const {encrypted,...ownerAndTarget} = attempt;
  return { attempt:{...ownerAndTarget,origin:callback.origin},
    values:await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,'oauth-state:'+stateHash,encrypted) };
}

export function oauthToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/.test(value);
}

interface ProviderIdentity {
  id: 'digitalocean' | 'bird' | 'brevo' | 'resend' | 'sumologic' | 'cloudconvert' | 'pagerduty' | 'bitly' | 'scrapingbee' | 'firecrawl';
  issuer: string;
  responseIssuers?: ReadonlySet<string>;
  name: string;
}

export async function registeredClient(env: Env, redirectUri: string, register: () => Promise<Values>) {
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
  const client = await register();
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, context, client);
  const saved = await db
    .prepare('UPDATE outbound_oauth_clients SET encrypted=?, lease_until=0 WHERE redirect_uri=? AND owner=?')
    .bind(encrypted, redirectUri, owner)
    .run();
  if (!saved.meta.changes) throw invalid();
  return client.clientId!;
}

export async function beginOAuthAttempt(
  provider: ProviderIdentity, env: Env, session: unknown, origin: string, label: string,
  reconnectId: string | undefined,
  clientForRedirect: (uri: string, previous?:Values) => Promise<string | {clientId:string;clientSecret?:string}>,
  clientState?:string
) {
  if (!isToken(session) || label.length > 80) throw invalid();
  const owner = await findOAuthOwnerSession(env.DB,session,origin);
  if (!(new URL(owner.origin).protocol === 'https:' || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(owner.origin))) throw invalid();
  const callbackPath = '/oauth/callback/' + provider.id;
  const redirectUri = owner.origin + callbackPath;
  const connectionId = reconnectId ?? crypto.randomUUID();
  const current = reconnectId
    ? await env.DB.prepare(
        `SELECT c.generation, k.encrypted FROM connections c JOIN outbound_oauth_grants g ON g.connection_id=c.id
    JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id=?`
      )
        .bind(reconnectId, provider.id)
        .first<{ generation: number; encrypted: string }>()
    : null;
  if (reconnectId && !current) throw invalid();
  const previous = current ? await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, connectionId, current.encrypted) : undefined;
  const expectedAccount = previous?.account;
  if (reconnectId && !expectedAccount) throw invalid();
  const client = await clientForRedirect(redirectUri,previous);
  const {clientId,clientSecret} = typeof client === 'string' ? {clientId:client,clientSecret:undefined} : client;
  const verifier = createToken();
  const state = await savePendingOAuthAttempt(env,{
    ...owner,connection_id:connectionId,expected_generation:current?.generation ?? null,label:label.trim() || provider.name
  },provider.issuer,callbackPath,{
    verifier,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(clientState===undefined?{}:{clientState}),
    ...(expectedAccount ? { expectedAccount } : {}),
    ...(provider.id==='pagerduty'&&previous?.site?{previousSite:previous.site}:{})
  });
  return {client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state,
    code_challenge: await digestToken(verifier), code_challenge_method: 'S256'};
}

export async function consumeOAuthAttempt(
  provider: ProviderIdentity, env: Env, session: unknown, callback: URL, requireIssuer: boolean
) {
  const params = callback.searchParams;
  const state = params.get('state');
  const callbackIssuer=params.get('iss');
  if (
    !isToken(session) ||
    !isToken(state) ||
    callback.pathname !== '/oauth/callback/' + provider.id ||
    ['state', 'iss', 'code', 'error'].some((key) => params.getAll(key).length > 1) ||
    ((requireIssuer || callbackIssuer!==null) && (callbackIssuer===null ||
      !(provider.responseIssuers?.has(callbackIssuer) ?? callbackIssuer===provider.issuer)))
  )
    throw invalid();
  const {attempt,values} = await consumePendingOAuthAttempt(env,session,state,callback,provider.issuer);
  if (params.has('error')) return null;
  const code = params.get('code');
  if (!oauthToken(code)) throw invalid();
  const { verifier, clientId, clientSecret, expectedAccount, clientState, previousSite } = values;
  if (!isToken(verifier) || !clientId) throw invalid();
  return { attempt, clientId, clientSecret, expectedAccount, clientState, previousSite, params: {
    grant_type: 'authorization_code', code, redirect_uri: callback.origin + callback.pathname, code_verifier: verifier
  }};
}

export async function saveOAuthGrant(env: Env, provider: Pick<ProviderIdentity,'id'> | {id:'github'}, attempt: Attempt, values: Values,
  revokeReplaced?: (previous: Values) => Promise<boolean>) {
  const now = Date.now();
  const id = attempt.connection_id;
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, values);
  const db = env.DB;
  const generation = attempt.expected_generation;
  const create = generation === null;
  const authority = ownerSessionParameters(attempt);
  const authorized = `EXISTS(SELECT 1 ${activeOwnerSession})`;
  const statements = create
    ? [
        db
          .prepare(
            `INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    SELECT ?, ?,?,'pending',?,? WHERE (SELECT COUNT(*) FROM connections) < ? AND ${authorized}`
          )
          .bind(id, provider.id, attempt.label, new Date(now).toISOString(), now, connectionLimit,...authority),
        db.prepare('INSERT INTO credentials SELECT id,? FROM connections WHERE id=? AND changes()=1').bind(encrypted,id),
        db
          .prepare('INSERT INTO outbound_oauth_grants(connection_id) SELECT connection_id FROM credentials WHERE connection_id=? AND encrypted=?')
          .bind(id,encrypted)
      ]
    : [
        db
          .prepare(
            `UPDATE credentials SET encrypted=? WHERE connection_id=? AND EXISTS
    (SELECT 1 FROM connections WHERE id=? AND provider_id=? AND generation=?) AND ${authorized}`
          )
          .bind(encrypted,id,id,provider.id,generation,...authority),
        db
          .prepare(
            `UPDATE outbound_oauth_grants SET version=version+1,refresh_owner=NULL,refresh_until=NULL,reauthorize=0
    WHERE connection_id=? AND EXISTS(SELECT 1 FROM credentials WHERE connection_id=? AND encrypted=?)`
          )
          .bind(id, id, encrypted),
        db
          .prepare(
            `UPDATE connections SET generation=generation+1,status='pending',last_error=NULL,due_at=?,lease_token=NULL,lease_until=NULL,processing_until=NULL
    WHERE id=? AND generation=? AND EXISTS(SELECT 1 FROM credentials WHERE connection_id=? AND encrypted=?)`
          )
          .bind(now,id,generation,id,encrypted)
      ];
  if (create || revokeReplaced === undefined) {
    const [saved] = await db.batch(statements);
    if (!saved?.meta.changes) throw invalid();
    return id;
  }
  // Capture the old grant in the same transaction that replaces it and invalidates old leases.
  const [previous,saved] = await db.batch<{encrypted:string}>([
    db.prepare(`SELECT k.encrypted FROM credentials k JOIN connections c ON c.id=k.connection_id
      WHERE c.id=? AND c.provider_id=? AND c.generation=?`).bind(id, provider.id, generation),
    ...statements
  ]);
  if (!saved?.meta.changes) throw invalid();
  const replaced = previous?.results[0]?.encrypted;
  if (replaced) await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, replaced).then(revokeReplaced).catch(() => false);
  return id;
}

export async function rotateOAuthGrant<T extends Values>(
  env: Env, id: string, previous: string, exchange: () => Promise<T>, revoke: (values: T) => Promise<boolean>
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
    rotated = await exchange();
  } catch (cause) {
    if(cause instanceof OAuthTokenThrottled){
      const released=await db.prepare(`UPDATE outbound_oauth_grants SET refresh_owner=NULL,refresh_until=NULL
        WHERE connection_id=? AND refresh_owner=? AND version=?`).bind(id,owner,claim.version).run();
      if(released.meta.changes)throw cause;
      throw new ReauthorizationRequired();
    }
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
    await revoke(rotated);
    throw new ProviderError('upstream_error');
  }
  return rotated;
}
