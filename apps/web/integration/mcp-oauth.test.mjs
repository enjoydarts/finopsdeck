import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';

const callback = 'https://client.example/callback';
const random = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(value).digest('base64url');
const workspace = fileURLToPath(new URL('..', import.meta.url));
const settingsPath = '/settings/mcp';
const sessionCookie = 'finopsdeck_session';

async function oauthFixture(t, { legacy = false } = {}) {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const directory = await mkdtemp(join(tmpdir(), 'finopsdeck-mcp-'));
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const configPath = join(directory, 'wrangler.json');
  config.main = resolve(dirname(built), config.main);
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  config.kv_namespaces = [{ binding: 'OAUTH_KV', id: '11111111111111111111111111111111' }];
  const setupToken = random();
  const password = random();
  await writeFile(configPath, JSON.stringify(config));
  const workers = [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: random() } }];
  if (legacy) {
    const provider = fileURLToPath(import.meta.resolve('@cloudflare/workers-oauth-provider'));
    await copyFile(provider, join(directory, 'oauth-provider.mjs'));
    const main = join(directory, 'legacy.mjs');
    await writeFile(main, `
      import { OAuthAuthorizationServer } from './oauth-provider.mjs';

      export default {
        async fetch(request, env) {
          const issuer = new URL(request.url).origin;
          const oauth = new OAuthAuthorizationServer({ issuer, resources: [issuer + '/mcp'] }).getOAuthApi(env);
          const auth = await oauth.parseAuthRequest(request);
          const grant = await oauth.completeAuthorization({
            request: auth, scope: ['mcp:read'], userId: 'admin', metadata: {}, props: {}
          });
          return Response.redirect(grant.redirectTo, 303);
        }
      };
    `);
    workers.push({ config: { name: 'legacy-issuer', main, compatibility_date: config.compatibility_date, kv_namespaces: config.kv_namespaces } });
  }
  server = createTestHarness({ root: directory, workers });
  const { url } = await server.listen();
  const base = url.origin;
  const resource = base + '/mcp';
  const { DB } = await server.getWorker().getEnv();
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const migration of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(migration,migrations), 'utf8');
    await DB.batch(unstable_splitSqlQuery(sql).map((statement) => DB.prepare(statement)));
  }
  function fetchPath(path, opts = {}) {
    return server.fetch(new URL(path, base).href, { redirect: 'manual', ...opts });
  }
  function newBrowser(session) {
    const cookies = new Map();
    if (session) cookies.set(sessionCookie, session);
    async function browser(path, form) {
      const headers = { cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '), accept: 'text/html' };
      const response = await fetchPath(path, form ? { method: 'POST', headers: { ...headers, origin: base }, body: new URLSearchParams(form) } : { headers });
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';', 1)[0];
        const i = pair.indexOf('=');
        const key = pair.slice(0, i);
        const value = pair.slice(i + 1);
        if (value) cookies.set(key, value);
        else cookies.delete(key);
      }
      return response;
    }
    return Object.assign(browser, { cookies });
  }
  const token = (form,language) => fetchPath('/oauth/token',{
    method:'POST',body:new URLSearchParams(form),headers:language ? {'accept-language':language} : {}
  });
  const mcp = (bearer) => fetchPath('/mcp', { method: 'POST', headers: { ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const browser = newBrowser();
  const setup = () => browser('/setup', { setupToken, password, locale: 'ja', timeZone: 'UTC', displayCurrency: 'USD' });
  const legacyAuthorize = (path) => server.getWorker('legacy-issuer').fetch(new URL(path, base).href, { redirect: 'manual' });
  return { DB, base, resource, browser, newBrowser, setup, password, fetchPath, token, mcp, legacyAuthorize };
}

async function registerClient(browser, name = 'Desktop calendar') {
  const registered = await browser(settingsPath + '?/register', { name, redirectUri: callback });
  assert.equal(registered.status, 200);
  const client = (await registered.text()).match(/<code data-created-client(?:="")?>([A-Za-z0-9_-]{16})<\/code>/)?.[1];
  assert.ok(client, 'the registration shows the public client ID');
  return client;
}

function authorization(client, resource) {
  const verifier = random();
  const params = { response_type: 'code', client_id: client, redirect_uri: callback, scope: 'mcp:read', state: random(), resource,
    code_challenge: hash(verifier), code_challenge_method: 'S256' };
  const authorize = (overrides = {}) => '/authorize?' + new URLSearchParams({ ...params, ...overrides });
  const exchange = (code) => ({ grant_type: 'authorization_code', client_id: client, code, redirect_uri: callback, resource, code_verifier: verifier });
  const refresh = (token) => ({ grant_type: 'refresh_token', client_id: client, refresh_token: token, resource });
  return { params, authorize, exchange, refresh };
}

async function consentPage(browser, authorize) {
  const response = await browser(authorize());
  assert.equal(response.status, 200);
  const page = await response.text();
  const handle = page.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(handle, 'the authorization page shows a consent handle');
  return { page, handle };
}

function approvalCode(response) {
  assert.equal(response.status, 303);
  const redirected = new URL(response.headers.get('location'));
  assert.equal(redirected.origin + redirected.pathname, callback);
  const code = redirected.searchParams.get('code');
  assert.ok(code, 'the callback receives an authorization code');
  return code;
}

async function approve(browser, { authorize }) {
  const { handle } = await consentPage(browser, authorize);
  return approvalCode(await browser('/authorize', { decision: 'approve', handle }));
}

async function tokenPair(response) {
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.ok(result.access_token);
  assert.ok(result.refresh_token);
  return result;
}

async function invalidGrant(response,description) {
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error,'invalid_grant');
  if (description) assert.equal(body.error_description,description);
}

async function memberSession(DB, id, role) {
  const session = random();
  await DB.batch([
    DB.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
      VALUES (?,?,'active','ja','UTC','USD',?) ON CONFLICT(id) DO NOTHING`).bind(id, role, new Date().toISOString()),
    DB.prepare('INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at) VALUES (?,?,?)')
      .bind(hash(session), id, Date.now() + 86_400_000)
  ]);
  return session;
}

test('local Worker OAuth discovery, explicit consent, PKCE, audience, refresh and revocation', { timeout: 60_000 }, async (t) => {
  const { base, browser, fetchPath, mcp, password, resource, setup, token } = await oauthFixture(t);
  assert.equal((await fetchPath('/.well-known/oauth-authorization-server')).status, 404);
  assert.equal((await setup()).status, 303);
  const challenge = await mcp();
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /scope="mcp:read"/);
  const pr = await (await fetchPath(challenge.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1])).json();
  assert.equal(pr.resource, resource);
  assert.deepEqual(pr.authorization_servers, [base]);
  assert.equal((await fetchPath('https://alias.example/.well-known/oauth-protected-resource')).status, 404);
  const metadata = await (await fetchPath('/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, base);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.scopes_supported, ['mcp:read']);
  assert.equal(metadata.client_id_metadata_document_supported, false);
  assert.equal(metadata.registration_endpoint, undefined);
  assert.equal((await fetchPath(settingsPath)).headers.get('location'), '/login');
  const client = await registerClient(browser);

  const { params, authorize, exchange, refresh } = authorization(client, resource);
  assert.equal((await browser(authorize({ redirect_uri: 'https://other.example/callback' }))).status, 400);
  for (const [invalid, expected] of [[{ resource: resource + '?extra=1' }, 'invalid_target'], [{ scope: 'write' }, 'invalid_scope'], [{ code_challenge_method: 'plain' }, 'invalid_request']]) {
    const result = await browser(authorize(invalid));
    assert.equal(new URL(result.headers.get('location')).searchParams.get('error'), expected);
  }

  browser.cookies.clear();
  assert.equal((await browser(authorize())).headers.get('location'), '/login');
  assert.equal((await browser('/login', { password })).status, 303);
  assert.equal((await browser('/')).headers.get('location'), authorize());
  async function consent() {
    const { page, handle } = await consentPage(browser, authorize);
    assert.match(page, /アクセスを許可/);
    assert.match(page, /client\.example/);
    assert.match(page, /Desktop calendar/);
    return handle;
  }
  const denied = await browser('/authorize', { decision: 'deny', handle: await consent() });
  assert.equal(new URL(denied.headers.get('location')).searchParams.get('error'), 'access_denied');
  const handle = await consent();
  const sessionOnly = sessionCookie + '=' + browser.cookies.get(sessionCookie);
  const form = new URLSearchParams({ decision: 'approve', handle });
  assert.equal((await fetchPath('/authorize', { method: 'POST', headers: { origin: base, cookie: sessionOnly }, body: form })).status, 400);
  assert.equal((await fetchPath('/authorize', { method: 'POST', headers: { origin: 'https://other.example', cookie: sessionOnly }, body: form })).status, 403);
  const approved = await browser('/authorize', { decision: 'approve', handle });
  assert.equal(approved.status, 303);
  const redirected = new URL(approved.headers.get('location'));
  assert.equal(redirected.origin + redirected.pathname, callback);
  assert.equal(redirected.searchParams.get('state'), params.state);
  assert.equal(redirected.searchParams.get('iss'), base);
  assert.equal((await browser('/authorize', { decision: 'approve', handle })).status, 400);
  const codeExchange = exchange(redirected.searchParams.get('code'));
  assert.equal((await token({ ...codeExchange, resource: base + '/api/v1' })).status, 400);
  assert.equal((await token({ ...codeExchange, code_verifier: random() })).status, 400);
  const grant = await tokenPair(await token(codeExchange));
  assert.equal(grant.expires_in, 3600);
  assert.equal(grant.scope, 'mcp:read');
  assert.equal((await mcp(grant.access_token)).status, 200);
  assert.equal((await fetchPath('/api/v1/balances', { headers: { authorization: 'Bearer ' + grant.access_token } })).status, 401);
  const renewed = await tokenPair(await token(refresh(grant.refresh_token)));
  assert.notEqual(renewed.refresh_token, grant.refresh_token);
  assert.equal((await mcp(renewed.access_token)).status, 200);
  assert.equal((await token({ client_id: client, token: renewed.refresh_token, token_type_hint: 'refresh_token' })).status, 200);
  assert.equal((await mcp(renewed.access_token)).status, 401);
  assert.equal((await token(codeExchange)).status, 400);
  assert.equal((await browser(settingsPath + '?/revoke', { clientId: client })).status, 200);
  assert.equal((await browser(authorize())).status, 400);
});

test('MCP OAuth consent is tied to the workspace owner’s exact browser session', { timeout: 60_000 }, async (t) => {
  const { DB, browser, resource, setup } = await oauthFixture(t);
  assert.equal((await setup()).status, 303);
  const client = await registerClient(browser);
  const { authorize } = authorization(client, resource);
  const bootstrapSession = browser.cookies.get(sessionCookie);
  const ownerId = random();
  const firstSession = await memberSession(DB, ownerId, 'owner');
  const secondSession = await memberSession(DB, ownerId, 'owner');
  const { handle } = await consentPage(browser, authorize);

  // Keep the OAuth consent cookie while replacing only the application session.
  browser.cookies.set(sessionCookie, firstSession);
  assert.equal((await browser('/authorize', { decision: 'approve', handle })).status, 400);
  assert.equal((await browser('/authorize', { decision: 'deny', handle })).status, 400);
  browser.cookies.set(sessionCookie, bootstrapSession);
  await approvalCode(await browser('/authorize', { decision: 'approve', handle }));
  const firstTab = await consentPage(browser,authorize);
  const secondTab = await consentPage(browser,authorization(client,resource).authorize);
  await approvalCode(await browser('/authorize',{ decision:'approve',handle:firstTab.handle }));
  await approvalCode(await browser('/authorize',{ decision:'approve',handle:secondTab.handle }));

  browser.cookies.set(sessionCookie, firstSession);
  const pending = await consentPage(browser, authorize);
  browser.cookies.set(sessionCookie, secondSession);
  assert.equal((await browser('/authorize', { decision: 'approve', handle: pending.handle })).status, 400);
  await approve(browser, { authorize });
});

test('owner-issued MCP grants survive independently until owner authority or the client is revoked', { timeout: 60_000 }, async (t) => {
  const { DB, browser, mcp, newBrowser, resource, setup, token } = await oauthFixture(t);
  assert.equal((await setup()).status, 303);
  const ownerId = random();
  const owner = newBrowser(await memberSession(DB, ownerId, 'owner'));
  const settings = await owner('/settings');
  assert.equal(settings.status, 200);
  assert.match(await settings.text(), /href="\/settings\/mcp"/);
  assert.equal((await owner(settingsPath)).status, 200);
  const client = await registerClient(owner);
  const flow = authorization(client, resource);
  const bootstrapGrant = await tokenPair(await token(flow.exchange(await approve(browser, flow))));
  const ownerGrant = await tokenPair(await token(flow.exchange(await approve(owner, flow))));
  assert.equal((await mcp(bootstrapGrant.access_token)).status, 200);
  assert.equal((await mcp(ownerGrant.access_token)).status, 200);
  const refreshedOwnerGrant = await tokenPair(await token({ ...flow.refresh(ownerGrant.refresh_token),scope:'mcp:read mcp:read' }));
  assert.equal((await mcp(refreshedOwnerGrant.access_token)).status, 200);

  const pendingFlow = authorization(await registerClient(owner, 'Pending exchange'), resource);
  const pendingExchange = pendingFlow.exchange(await approve(owner, pendingFlow));
  const untriedFlow = authorization(await registerClient(owner, 'Pending after promotion'), resource);
  const untriedExchange = untriedFlow.exchange(await approve(owner, untriedFlow));
  const pendingConsent = await consentPage(owner, flow.authorize);
  for (const role of ['admin', 'viewer']) {
    const member = newBrowser(await memberSession(DB, random(), role));
    assert.equal((await member(flow.authorize())).status, 403);
    assert.equal((await member('/authorize', { decision: 'approve', handle: pendingConsent.handle })).status, 403);
    assert.equal((await member(settingsPath)).status, 403);
    assert.equal((await member(settingsPath + '?/register', { name: 'Forbidden client', redirectUri: callback })).status, 403);
    assert.equal((await member(settingsPath + '?/revoke', { clientId: client })).status, 403);
  }

  const setRole = (role) => DB.prepare('UPDATE workspace_members SET role=? WHERE id=?').bind(role, ownerId).run();
  await setRole('admin');
  assert.equal((await owner('/authorize', { decision: 'approve', handle: pendingConsent.handle })).status, 403);
  await invalidGrant(await token(pendingExchange,'ja'),'The workspace authorization is no longer active. Authorize the client again.');
  await invalidGrant(await token(flow.refresh(refreshedOwnerGrant.refresh_token)));
  assert.equal((await mcp(refreshedOwnerGrant.access_token)).status, 401);
  assert.equal((await mcp(bootstrapGrant.access_token)).status, 200);

  await setRole('owner');
  assert.equal((await owner('/authorize', { decision: 'approve', handle: pendingConsent.handle })).status, 400);
  await invalidGrant(await token(untriedExchange));
  await invalidGrant(await token(flow.refresh(refreshedOwnerGrant.refresh_token)));
  assert.equal((await mcp(refreshedOwnerGrant.access_token)).status, 401);
  assert.equal((await mcp(bootstrapGrant.access_token)).status, 200);
  const freshGrant = await tokenPair(await token(flow.exchange(await approve(owner, flow))));
  assert.equal((await mcp(freshGrant.access_token)).status, 200);

  assert.equal((await owner(settingsPath + '?/revoke', { clientId: client })).status, 200);
  assert.equal((await mcp(bootstrapGrant.access_token)).status, 401);
  assert.equal((await mcp(freshGrant.access_token)).status, 401);
  const revokedClient = await token(flow.refresh(freshGrant.refresh_token));
  assert.equal(revokedClient.status, 401);
  assert.equal((await revokedClient.json()).error, 'invalid_client');
  assert.equal((await owner(flow.authorize())).status, 400);
});

test('legacy MCP grants remain usable until the bootstrap owner first loses authority', { timeout: 60_000 }, async (t) => {
  const { DB, browser, fetchPath, legacyAuthorize, mcp, newBrowser, resource, setup, token } = await oauthFixture(t, { legacy: true });
  assert.equal((await setup()).status, 303);
  const remainingId = random();
  const remainingOwner = newBrowser(await memberSession(DB, remainingId, 'owner'));
  const flow = authorization(await registerClient(browser, 'Existing legacy client'), resource);
  const code = approvalCode(await legacyAuthorize(flow.authorize()));
  const grant = await tokenPair(await token(flow.exchange(code)));
  assert.equal((await mcp(grant.access_token)).status, 200);
  const refreshedGrant = await tokenPair(await token(flow.refresh(grant.refresh_token)));
  assert.equal((await mcp(refreshedGrant.access_token)).status, 200);
  const pendingFlow = authorization(await registerClient(browser, 'Legacy pending exchange'), resource);
  const pendingExchange = pendingFlow.exchange(approvalCode(await legacyAuthorize(pendingFlow.authorize())));
  const created = await browser('/settings?/createToken', { label: 'Shared read token' });
  assert.equal(created.status, 200);
  const sharedToken = (await created.text()).match(/value="([A-Za-z0-9_-]{43})"[^>]*aria-describedby="token-warning"/)?.[1];
  assert.ok(sharedToken, 'the existing shared token workflow returns a token');

  await DB.prepare('UPDATE workspace_installation_authority SET owner_id=? WHERE id=1').bind(remainingId).run();
  const setStatus = (status) => DB.prepare("UPDATE workspace_members SET status=? WHERE id='bootstrap-owner'").bind(status).run();
  await setStatus('suspended');
  assert.equal((await mcp(refreshedGrant.access_token)).status, 401);
  await invalidGrant(await token(flow.refresh(refreshedGrant.refresh_token)));
  assert.equal((await browser(settingsPath)).headers.get('location'), '/login');
  const sharedRead = await fetchPath('/api/v1/balances', { headers: { authorization: 'Bearer ' + sharedToken } });
  assert.equal(sharedRead.status, 200);
  assert.equal((await mcp(sharedToken)).status, 200);
  const remainingFlow = authorization(await registerClient(remainingOwner, 'Active owner client'), resource);
  const remainingGrant = await tokenPair(await token(remainingFlow.exchange(await approve(remainingOwner, remainingFlow))));
  assert.equal((await mcp(remainingGrant.access_token)).status, 200);

  await setStatus('active');
  assert.equal((await browser(settingsPath)).status, 200);
  assert.equal((await mcp(refreshedGrant.access_token)).status, 401);
  await invalidGrant(await token(flow.refresh(refreshedGrant.refresh_token)));
  await invalidGrant(await token(pendingExchange));
});
