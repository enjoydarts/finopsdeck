import { decryptCredentials, isToken } from '../../../../../packages/core/src/security.ts';
import { githubRateLimitError, object, ProviderError, type CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { collectGitHubBilling } from '../../../../../packages/providers/github/collection.ts';
import { isGitHubOrganizationId as savedId } from '../../../../../packages/providers/github/billing.ts';
import { collectProviderHistory, collectProviderPage, findProvider } from '../../../../../packages/providers/src/index.ts';
import { consumePendingOAuthAttempt, findOAuthOwnerSession, ReauthorizationRequired, saveOAuthGrant, savePendingOAuthAttempt } from './outbound-oauth-store.ts';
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
function slug(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/i.test(value);
}

function numericId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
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
    const rateLimit = await githubRateLimitError(response,signal);
    if (rateLimit) throw rateLimit;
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

async function consumeAttempt(env: Env, session: string, callback: URL, stage: Stage) {
  const state = callback.searchParams.get('state');
  if (!isToken(state) || callback.pathname !== stage ||
      ['state', 'code', 'installation_id', 'setup_action', 'error'].some(key => callback.searchParams.getAll(key).length > 1)) throw invalid();
  return consumePendingOAuthAttempt(env,session,state,callback,issuer);
}

export async function beginGitHub(env: Env, session: unknown, origin: string, label: string, organization?: string, reconnectId?: string) {
  if (!isToken(session) || label.length > 80) throw invalid();
  const owner = await findOAuthOwnerSession(env.DB,session,origin);
  const canonical = owner.origin;
  if (new URL(canonical).protocol !== 'https:') throw invalid();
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
    ...owner,
    connection_id: reconnectId ?? crypto.randomUUID(),
    expected_generation: current?.generation ?? null,
    label: current?.label ?? (label.trim() || findProvider('github')!.name)
  };
  const state = await savePendingOAuthAttempt(env,attempt,issuer,githubRegisterPath,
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
  const state = await savePendingOAuthAttempt(env,attempt,issuer,githubInstallPath,grant,false);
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
  const credentials = await githubReadCredentials(grant,fetcher);
  // Either usage endpoint can establish access before the first charge appears.
  await collectGitHubBilling(findProvider('github')!,credentials,new Date().toISOString(),fetcher,'usage');
  return saveOAuthGrant(env,{id:'github'},attempt,grant);
}

export async function collectGitHubApp(_env: Env, _id: string, _encrypted: string, values: Values, asOf: string,
  fetcher: typeof fetch = fetch, receivedAt?: () => string): Promise<CollectionPage> {
  const credentials = await githubReadCredentials(values,fetcher);
  try {
    return await collectProviderPage('github',credentials,asOf,undefined,fetcher,receivedAt,values.accountId);
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'unauthorized') throw new ReauthorizationRequired(error.sources);
    throw error;
  }
}

export async function collectGitHubAppHistory(values: Values, date: string, observedAt: string,
  fetcher: typeof fetch = fetch, receivedAt?: () => string): Promise<CollectionPage> {
  const credentials = await githubReadCredentials(values,fetcher);
  return collectProviderHistory('github',credentials,date,observedAt,fetcher,undefined,receivedAt,values.accountId);
}
