import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';

const callback = 'https://client.example/callback';
const random = () => randomBytes(32).toString('base64url');
const workspace = fileURLToPath(new URL('..', import.meta.url));

test('local Worker OAuth discovery, explicit consent, PKCE, audience, refresh and revocation', { timeout: 60_000 }, async () => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const directory = await mkdtemp(join(tmpdir(), 'finopsdeck-mcp-'));
  const configPath = join(directory, 'wrangler.json');
  config.main = resolve(dirname(built), config.main);
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  config.kv_namespaces = [{ binding: 'OAUTH_KV', id: '11111111111111111111111111111111' }];
  const setupToken = random();
  const password = random();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({ root: directory, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: random() } }] });
  try {
    const { url } = await server.listen();
    const base = url.origin;
    const resource = base + '/mcp';
    const { DB } = await server.getWorker().getEnv();
    const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
    for (const migration of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(migration,migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map((statement) => DB.prepare(statement)));
    }
    const cookies = new Map();
    function fetchPath(path, opts = {}) {
      return server.fetch(new URL(path, base).href, { redirect: 'manual', ...opts });
    }
    async function browser(path, form) {
      const headers = { cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '), accept: 'text/html' };
      const response = await fetchPath(path, form ? { method: 'POST', headers: { ...headers, origin: base }, body: new URLSearchParams(form) } : { headers });
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';', 1)[0];
        const i = pair.indexOf('=');
        cookies.set(pair.slice(0, i), pair.slice(i + 1));
      }
      return response;
    }
    const token = (form) => fetchPath('/oauth/token', { method: 'POST', body: new URLSearchParams(form) });
    const mcp = (bearer) => fetchPath('/mcp', { method: 'POST', headers: { ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });

    assert.equal((await fetchPath('/.well-known/oauth-authorization-server')).status, 404);
    const setup = await browser('/setup', { setupToken, password, locale: 'ja', timeZone: 'UTC', displayCurrency: 'USD' });
    assert.equal(setup.status, 303);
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
    assert.equal((await fetchPath('/settings/mcp')).headers.get('location'), '/login');
    const registered = await browser('/settings/mcp?/register', { name: 'Desktop calendar', redirectUri: callback });
    assert.equal(registered.status, 200);
    const client = (await registered.text()).match(/<code data-created-client(?:="")?>([A-Za-z0-9_-]{16})<\/code>/)?.[1];
    assert.ok(client, 'the registration shows the public client ID');

    const verifier = random();
    const params = { response_type: 'code', client_id: client, redirect_uri: callback, scope: 'mcp:read', state: random(), resource,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' };
    const authorize = (overrides = {}) => '/authorize?' + new URLSearchParams({ ...params, ...overrides });
    assert.equal((await browser(authorize({ redirect_uri: 'https://other.example/callback' }))).status, 400);
    for (const [invalid, expected] of [[{ resource: resource + '?extra=1' }, 'invalid_target'], [{ scope: 'write' }, 'invalid_scope'], [{ code_challenge_method: 'plain' }, 'invalid_request']]) {
      const result = await browser(authorize(invalid));
      assert.equal(new URL(result.headers.get('location')).searchParams.get('error'), expected);
    }

    cookies.clear();
    assert.equal((await browser(authorize())).headers.get('location'), '/login');
    assert.equal((await browser('/login', { password })).status, 303);
    assert.equal((await browser('/')).headers.get('location'), authorize());
    async function consent() {
      const response = await browser(authorize());
      assert.equal(response.status, 200);
      const page = await response.text();
      assert.match(page, /アクセスを許可/);
      assert.match(page, /client\.example/);
      assert.match(page, /Desktop calendar/);
      return page.match(/name="handle" value="([^"]+)"/)[1];
    }
    const denied = await browser('/authorize', { decision: 'deny', handle: await consent() });
    assert.equal(new URL(denied.headers.get('location')).searchParams.get('error'), 'access_denied');
    const handle = await consent();
    const sessionOnly = 'finopsdeck_session=' + cookies.get('finopsdeck_session');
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
    const exchange = { grant_type: 'authorization_code', client_id: client, code: redirected.searchParams.get('code'), redirect_uri: callback, resource, code_verifier: verifier };
    assert.equal((await token({ ...exchange, resource: base + '/api/v1' })).status, 400);
    assert.equal((await token({ ...exchange, code_verifier: random() })).status, 400);
    const issued = await token(exchange);
    assert.equal(issued.status, 200);
    const grant = await issued.json();
    assert.equal(grant.expires_in, 3600);
    assert.equal(grant.scope, 'mcp:read');
    assert.equal((await mcp(grant.access_token)).status, 200);
    await DB.prepare("UPDATE workspace_members SET status='suspended' WHERE id='bootstrap-owner'").run();
    assert.equal((await mcp(grant.access_token)).status, 401);
    assert.equal((await browser('/settings/mcp')).headers.get('location'), '/login');
    await DB.prepare("UPDATE workspace_members SET status='active' WHERE id='bootstrap-owner'").run();
    assert.equal((await mcp(grant.access_token)).status, 200);
    assert.equal((await fetchPath('/api/v1/balances', { headers: { authorization: 'Bearer ' + grant.access_token } })).status, 401);
    const refreshed = await token({ grant_type: 'refresh_token', client_id: client, refresh_token: grant.refresh_token, resource });
    assert.equal(refreshed.status, 200);
    const renewed = await refreshed.json();
    assert.notEqual(renewed.refresh_token, grant.refresh_token);
    assert.equal((await mcp(renewed.access_token)).status, 200);
    assert.equal((await token({ client_id: client, token: renewed.refresh_token, token_type_hint: 'refresh_token' })).status, 200);
    assert.equal((await mcp(renewed.access_token)).status, 401);
    assert.equal((await token(exchange)).status, 400);
    assert.equal((await browser('/settings/mcp?/revoke', { clientId: client })).status, 200);
    assert.equal((await browser(authorize())).status, 400);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
