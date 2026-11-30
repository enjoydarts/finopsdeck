import { createToken, decryptCredentials, digestToken, encryptCredentials, isToken } from '../../../../../packages/core/src/security.ts';
import { decimal, object, previousUtcDay, ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { collectProviderPage, findProvider } from '../../../../../packages/providers/src/index.ts';
import { ReauthorizationRequired } from './digitalocean-oauth.ts';
import { connectionLimit } from './connection-limit.ts';
import { readBoundedBody } from './request-body.ts';

const issuer = 'https://github.com';
const apiOrigin = 'https://api.github.com';
export const githubRegisterPath = '/oauth/callback/github/register';
export const githubInstallPath = '/oauth/callback/github/install';
const permission = 'organization_administration';
const readPermissions = { [permission]: 'read' };
const invalid = () => new ProviderError('invalid_credentials');

type Values = Record<string, string>;
type Stage = typeof githubRegisterPath | typeof githubInstallPath;
interface Attempt {
  connection_id: string;
  expected_generation: number | null;
  label: string;
}

function slug(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/i.test(value);
}

function numericId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function savedId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && numericId(Number(value));
}

function expectedPermissions(value: unknown) {
  const permissions = object(value);
  return permissions[permission] === 'read' && Object.entries(permissions).every(([name, access]) =>
    access === 'read' && (name === permission || name === 'metadata'));
}

function bearer(value: unknown): value is string {
  return typeof value === 'string' && /^ghs_[A-Za-z0-9_.-]{1,4092}$/.test(value);
}

async function githubJson(path: string, init: RequestInit, fetcher: typeof fetch) {
  const url = new URL(path, apiOrigin);
  if (url.origin !== apiOrigin) throw new ProviderError('invalid_manifest');
  const headers = new Headers(init.headers);
  headers.set('accept', 'application/vnd.github+json');
  headers.set('user-agent', 'FinOpsDeck');
  headers.set('x-github-api-version', '2026-03-10');
  if (init.body) headers.set('content-type', 'application/json');
  const signal = AbortSignal.timeout(8_000);
  let response: Response | undefined;
  try {
    response = await fetcher(url, { ...init, headers, signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' });
    if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0'))
      throw new ProviderError('rate_limited');
    if (response.status === 401 || response.status === 403 || response.status === 404) throw new ReauthorizationRequired();
    if (!response.ok) throw new ProviderError('upstream_error');
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType !== 'application/json' && !contentType?.endsWith('+json')) throw new ProviderError('invalid_response');
    const bytes = await readBoundedBody(response, 256 * 1024);
    if (!bytes) throw new ProviderError('response_too_large');
    return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch (error) {
    if (signal.aborted) throw new ProviderError('timeout');
    if (error instanceof ProviderError) throw error;
    if (error instanceof SyntaxError) throw new ProviderError('invalid_response');
    throw new ProviderError('upstream_error');
  } finally {
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
  }
}

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function der(tag: number, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const size = bytes.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Uint8Array.of(tag, ...length, ...bytes);
}

async function appJwt(values: Values) {
  if (!savedId(values.appId) || !/^[A-Za-z0-9._-]{1,128}$/.test(values.clientId ?? '') ||
      typeof values.privateKey !== 'string' || values.privateKey.length > 4096) throw invalid();
  const pem = /^-----BEGIN (RSA )?PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END \1PRIVATE KEY-----\s*$/.exec(values.privateKey);
  if (!pem?.[2]) throw invalid();
  let encoded = Uint8Array.from(atob(pem[2].replace(/[\r\n]/g, '')), (char) => char.charCodeAt(0));
  if (pem[1]) {
    // A GitHub PKCS#1 RSA key needs the PKCS#8 Version and rsaEncryption AlgorithmIdentifier.
    const pkcs8Header = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
    encoded = der(0x30, Uint8Array.of(...pkcs8Header, ...der(0x04, encoded)));
  }
  const key = await crypto.subtle.importKey('pkcs8', encoded, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const encoder = new TextEncoder();
  const now = Math.floor(Date.now() / 1_000);
  const header = base64Url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = base64Url(encoder.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: values.clientId })));
  const unsigned = header + '.' + payload;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
  return 'Bearer ' + unsigned + '.' + base64Url(new Uint8Array(signature));
}

async function mintInstallationToken(values: Values, fetcher: typeof fetch) {
  if (values.transport !== 'github-app' || !savedId(values.installationId) || !slug(values.organization)) throw invalid();
  const response = await githubJson('/app/installations/' + values.installationId + '/access_tokens', {
    method: 'POST', headers: { authorization: await appJwt(values) }, body: JSON.stringify({ permissions: readPermissions })
  }, fetcher);
  const expires = typeof response.expires_at === 'string' ? Date.parse(response.expires_at) : NaN;
  const now = Date.now();
  if (!bearer(response.token) || !expectedPermissions(response.permissions) ||
      !Number.isFinite(expires) || expires <= now || expires > now + 3_660_000) throw new ProviderError('invalid_response');
  return response.token;
}

export async function githubReadCredentials(values: Values, fetcher: typeof fetch = fetch) {
  return { organization: values.organization!, apiKey: await mintInstallationToken(values,fetcher) };
}

async function saveAttempt(env: Env, session: string, origin: string, stage: Stage, attempt: Attempt, values: Values) {
  const state = createToken();
  const stateHash = await digestToken(state);
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, 'oauth-state:' + stateHash, values);
  const now = Date.now();
  const db = env.DB;
  const [, saved] = await db.batch([
    db.prepare('DELETE FROM outbound_oauth_attempts WHERE expires_at<=?').bind(now),
    db.prepare(`INSERT INTO outbound_oauth_attempts(state_hash,session_hash,connection_id,expected_generation,label,issuer,redirect_uri,encrypted,expires_at)
      SELECT ?,token_hash,?,?,?,?,?,?,? FROM sessions WHERE token_hash=? AND expires_at>? AND (SELECT COUNT(*) FROM outbound_oauth_attempts)<16
      ON CONFLICT(session_hash,connection_id) DO UPDATE SET state_hash=excluded.state_hash, expected_generation=excluded.expected_generation,
        label=excluded.label, issuer=excluded.issuer, redirect_uri=excluded.redirect_uri, encrypted=excluded.encrypted, expires_at=excluded.expires_at
      WHERE ?`)
      .bind(stateHash, attempt.connection_id, attempt.expected_generation, attempt.label, issuer, origin + stage, encrypted,
        now + 600_000, await digestToken(session), now, stage === githubRegisterPath ? 1 : 0)
  ]);
  if (!saved?.meta.changes) throw new ProviderError('rate_limited');
  return state;
}

async function consumeAttempt(env: Env, session: string, callback: URL, stage: Stage) {
  const state = callback.searchParams.get('state');
  if (!isToken(state) || callback.pathname !== stage ||
      ['state', 'code', 'installation_id', 'setup_action', 'error'].some(key => callback.searchParams.getAll(key).length > 1)) throw invalid();
  const stateHash = await digestToken(state);
  const sessionHash = await digestToken(session);
  const now = Date.now();
  const attempt = await env.DB.prepare(`DELETE FROM outbound_oauth_attempts WHERE state_hash=? AND session_hash=?
    AND expires_at>? AND issuer=? AND redirect_uri=? AND EXISTS(SELECT 1 FROM sessions WHERE token_hash=? AND expires_at>?)
    RETURNING connection_id,expected_generation,label,encrypted`)
    .bind(stateHash, sessionHash, now, issuer, callback.origin + stage, sessionHash, now)
    .first<Attempt & { encrypted: string }>();
  if (!attempt) throw invalid();
  const values = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, 'oauth-state:' + stateHash, attempt.encrypted);
  return { attempt, values };
}

export async function beginGitHub(env: Env, session: unknown, origin: string, label: string, organization?: string, reconnectId?: string) {
  if (!isToken(session) || label.length > 80) throw invalid();
  const canonical = await env.DB.prepare('SELECT canonical_origin FROM admin WHERE id=1').first<string>('canonical_origin');
  if (!canonical || origin !== canonical || new URL(canonical).protocol !== 'https:') throw invalid();
  const current = reconnectId ? await env.DB.prepare(`SELECT c.generation,c.label,k.encrypted FROM connections c
    JOIN outbound_oauth_grants g ON g.connection_id=c.id JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='github'`).bind(reconnectId).first<{ generation: number; label: string; encrypted: string }>() : null;
  let expectedAccount: string | undefined;
  if (reconnectId) {
    if (!current) throw invalid();
    const saved = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, reconnectId, current.encrypted);
    if (saved.transport !== 'github-app' || !savedId(saved.accountId)) throw invalid();
    expectedAccount = saved.accountId;
    organization ??= saved.organization;
  }
  if (!slug(organization) || organization.length > 39) throw invalid();
  organization = organization.toLowerCase();
  const attempt = {
    connection_id: reconnectId ?? crypto.randomUUID(),
    expected_generation: current?.generation ?? null,
    label: current?.label ?? (label.trim() || findProvider('github')!.name)
  };
  const state = await saveAttempt(env, session, origin, githubRegisterPath, attempt,
    { organization, ...(expectedAccount ? { expectedAccount } : {}) });
  const action = new URL('/organizations/' + organization + '/settings/apps/new', issuer);
  action.searchParams.set('state', state);
  const manifest = JSON.stringify({
    name: 'FinOpsDeck Billing ' + state.slice(0, 8).replaceAll(/[^a-z0-9]/gi, '0'),
    url: canonical,
    redirect_url: canonical + githubRegisterPath,
    setup_url: canonical + githubInstallPath,
    public: false,
    hook_attributes: { active: false, url: canonical },
    default_permissions: readPermissions,
    default_events: []
  });
  return { action: action.href, manifest };
}

export async function registerGitHubApp(env: Env, session: unknown, callback: URL, fetcher: typeof fetch = fetch) {
  if (!isToken(session)) throw invalid();
  const { attempt, values } = await consumeAttempt(env, session, callback, githubRegisterPath);
  const code = callback.searchParams.get('code');
  if (callback.searchParams.has('error')) return null;
  if (!code || !/^[A-Za-z0-9_-]{1,128}$/.test(code) || !slug(values.organization)) throw invalid();
  const app = await githubJson('/app-manifests/' + code + '/conversions', { method: 'POST' }, fetcher);
  const owner = object(app.owner);
  if (owner.type !== 'Organization' || typeof owner.login !== 'string' || owner.login.toLowerCase() !== values.organization ||
      !numericId(owner.id) || (values.expectedAccount !== undefined && values.expectedAccount !== String(owner.id)) ||
      !numericId(app.id) || !slug(app.slug) || typeof app.client_id !== 'string' || typeof app.pem !== 'string' ||
      !expectedPermissions(app.permissions) || !Array.isArray(app.events) || app.events.length) throw invalid();
  const grant = {
    transport: 'github-app', organization: values.organization, accountId: String(owner.id),
    appId: String(app.id), clientId: app.client_id, privateKey: app.pem
  };
  await appJwt(grant);
  const state = await saveAttempt(env, session, callback.origin, githubInstallPath, attempt, grant);
  const install = new URL('/apps/' + app.slug + '/installations/new', issuer);
  install.searchParams.set('state', state);
  return install.href;
}

export async function finishGitHubInstall(env: Env, session: unknown, callback: URL, fetcher: typeof fetch = fetch) {
  if (!isToken(session)) throw invalid();
  const { attempt, values } = await consumeAttempt(env, session, callback, githubInstallPath);
  const installationId = callback.searchParams.get('installation_id');
  const action = callback.searchParams.get('setup_action');
  if (callback.searchParams.has('error') || action === 'request') return null;
  if ((action !== null && action !== 'install') || !savedId(installationId) || !slug(values.organization) || !savedId(values.accountId)) throw invalid();
  // Fetch this private App's installation for the chosen org instead of trusting the callback ID.
  const installation = await githubJson('/orgs/' + values.organization + '/installation', {
    headers: { authorization: await appJwt(values) }
  }, fetcher);
  const account = object(installation.account);
  if (String(installation.id) !== installationId || String(installation.app_id) !== values.appId ||
      account.type !== 'Organization' || String(account.id) !== values.accountId ||
      typeof account.login !== 'string' || account.login.toLowerCase() !== values.organization ||
      installation.suspended_at != null || !expectedPermissions(installation.permissions) ||
      !Array.isArray(installation.events) || installation.events.length) throw invalid();
  const grant = { ...values, installationId };
  const apiKey = await mintInstallationToken(grant, fetcher);
  const { periodStart } = previousUtcDay(new Date().toISOString());
  const day = new Date(periodStart);
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth() + 1;
  const date = day.getUTCDate();
  const report = await githubJson(`/organizations/${values.organization}/settings/billing/ai_credit/usage?year=${year}&month=${month}&day=${date}`,
    { headers: { authorization: 'Bearer ' + apiKey } }, fetcher);
  const period = object(report.timePeriod);
  // An authenticated collection can be activated before its first charge appears.
  if (typeof report.organization !== 'string' || report.organization.toLowerCase() !== values.organization ||
      period.year !== year || period.month !== month || period.day !== date || !Array.isArray(report.usageItems))
    throw new ProviderError('invalid_response');
  for (const item of report.usageItems) {
    const row = object(item);
    if (row.unitType !== 'credits') throw new ProviderError('invalid_response');
    decimal(typeof row.netAmount === 'number' ? String(row.netAmount) : row.netAmount);
  }
  const id = attempt.connection_id;
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, grant);
  const db = env.DB;
  const now = Date.now();
  const generation = attempt.expected_generation;
  const [saved] = await db.batch(generation === null ? [
    db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      SELECT ?, 'github',?,'pending',?,? WHERE (SELECT COUNT(*) FROM connections) < ?`)
      .bind(id, attempt.label, new Date(now).toISOString(), now, connectionLimit),
    db.prepare('INSERT INTO credentials SELECT id,? FROM connections WHERE id=?').bind(encrypted, id),
    db.prepare('INSERT INTO outbound_oauth_grants(connection_id) SELECT id FROM connections WHERE id=?').bind(id)
  ] : [
    db.prepare(`UPDATE credentials SET encrypted=? WHERE connection_id=? AND EXISTS
      (SELECT 1 FROM connections WHERE id=? AND generation=? AND provider_id='github')`).bind(encrypted, id, id, generation),
    db.prepare(`UPDATE outbound_oauth_grants SET version=version+1,refresh_owner=NULL,refresh_until=NULL,reauthorize=0
      WHERE connection_id=? AND EXISTS(SELECT 1 FROM credentials WHERE connection_id=? AND encrypted=?)`).bind(id, id, encrypted),
    db.prepare(`UPDATE connections SET generation=generation+1,status='pending',last_error=NULL,due_at=?,lease_token=NULL,lease_until=NULL,processing_until=NULL
      WHERE id=? AND generation=? AND provider_id='github'`).bind(now, id, generation)
  ]);
  if (!saved?.meta.changes) throw invalid();
  return id;
}

export async function collectGitHubApp(_env: Env, _id: string, _encrypted: string, values: Values, asOf: string, fetcher: typeof fetch = fetch) {
  const credentials = await githubReadCredentials(values,fetcher);
  try {
    const page = await collectProviderPage('github', credentials, asOf, undefined, fetcher);
    return page.observations;
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'unauthorized') throw new ReauthorizationRequired();
    throw error;
  }
}
