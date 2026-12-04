import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { authenticator } from '../test/webauthn-fixture.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const origin = 'https://finopsdeck-oauth-fixture.example';
const organization = 'billing-fixture';
const connectPath = '/oauth/connect/github';
const registerPath = '/oauth/callback/github/register';
const installPath = '/oauth/callback/github/install';
const setupPath = '/connections/new/github';
const failed = setupPath + '?oauth=failed';
const canceled = setupPath + '?oauth=canceled';
const token = () => randomBytes(32).toString('base64url');

function fixtureWorker(entry, pem) {
  return `
    import worker from ${JSON.stringify('./' + basename(entry))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const database = new AsyncLocalStorage();
    export default {
      ...worker,
      fetch(request, env, ctx) {
        const { pathname, search } = new URL(request.url);
        const external = new Request(new URL(pathname + search, request.headers.get('x-fixture-origin')), request);
        return database.run(env.DB, () => worker.fetch(external, env, ctx));
      }
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      await database.getStore().prepare('INSERT INTO fixture_requests VALUES (?, ?)')
        .bind(request.method, url.href).run();
      if (request.method === 'POST' && url.href === 'https://api.github.com/app-manifests/fixture-code/conversions') {
        return Response.json({
          id: 201, slug: ${JSON.stringify(organization)}, client_id: 'fixture-client', pem: ${JSON.stringify(pem)},
          owner: { login: ${JSON.stringify(organization)}, id: 123, type: 'Organization' },
          permissions: { organization_administration: 'read', metadata: 'read' }, events: []
        });
      }
      throw new Error('Unexpected upstream request in provider OAuth integration');
    };
  `;
}

test('provider OAuth accepts passkey owners and binds callbacks to the initiating authorized session', { timeout: 60_000 }, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-provider-oauth-'));
  const setupToken = token();
  const password = token();
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  const fixture = join(bundle, 'oauth-fixture.mjs');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  await writeFile(fixture, fixtureWorker(config.main, privateKey));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({
    root, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: token() } }]
  });
  try {
    const base = (await server.listen()).url;
    const { DB } = await server.getWorker().getEnv();
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.prepare('CREATE TABLE fixture_requests (method TEXT NOT NULL, url TEXT NOT NULL)').run();

    function browser() {
      const cookies = new Map();
      return async (path, { form, json, host = origin } = {}) => {
        const body = form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined;
        const response = await server.fetch(new URL(path, base).href, {
          redirect: 'manual', method: body ? 'POST' : 'GET', body,
          headers: {
            accept: 'text/html',
            cookie: [...cookies].map(([key, value]) => key + '=' + value).join('; '),
            'x-fixture-origin': host,
            ...(body ? { origin: host } : {}),
            ...(json ? { 'content-type': 'application/json' } : {})
          }
        });
        for (const line of response.headers.getSetCookie()) {
          const pair = line.split(';', 1)[0];
          const i = pair.indexOf('=');
          if (pair.slice(i + 1)) cookies.set(pair.slice(0, i), pair.slice(i + 1));
          else cookies.delete(pair.slice(0, i));
        }
        return response;
      };
    }

    const bootstrap = browser();
    assert.equal((await bootstrap('/setup', {
      form: { setupToken, password, locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' }
    })).status, 303);

    async function enroll(displayName, role) {
      const invite = await bootstrap('/settings/team?/invite', { form: { displayName, role } });
      assert.equal(invite.status, 200);
      const code = (await invite.text()).match(/<code[^>]+\bdata-invite-code(?:=""|(?=[\s>]))[^>]*>([A-Za-z0-9_-]{43})<\/code>/)?.[1];
      assert.ok(code, 'invitation response contains a one-time code');
      const request = browser();
      const device = authenticator(origin);
      const enrollment = await request('/join/ceremony', { json: { step: 'options', code } });
      assert.equal(enrollment.status, 200);
      const { challenge, user } = await enrollment.json();
      assert.equal((await request('/join/ceremony', {
        json: { step: 'verify', response: device.register(challenge) }
      })).status, 200);
      return { request, device, id: user.id };
    }

    async function changeRole(memberId, expectedRole, role) {
      const response = await bootstrap('/settings/team/reauth', {
        json: { step: 'accessKey', password, change: { action: 'role', memberId, expectedRole, role, expectedStatus: 'active' } }
      });
      assert.equal(response.status, 200);
    }

    const viewer = await enroll('Billing viewer', 'viewer');
    const admin = await enroll('Billing admin', 'admin');
    const promoted = await enroll('Future owner', 'viewer');
    await changeRole(promoted.id, 'viewer', 'owner');
    const newOwnerSession = browser();
    const challenge = await newOwnerSession('/login/passkey', { json: { step: 'options' } });
    assert.equal(challenge.status, 200);
    assert.equal((await newOwnerSession('/login/passkey', {
      json: { step: 'verify', response: promoted.device.authenticate((await challenge.json()).challenge, promoted.id, 1) }
    })).status, 200);

    const connect = request => request(connectPath, { form: { label: 'Billing App', organization } });
    async function start(request) {
      const response = await connect(request);
      assert.equal(response.status, 200, 'an active owner can start GitHub App registration');
      const form = await response.text();
      const [, actionUrl] = form.match(/<form method="post" action="([^"]+)"/) ?? [];
      assert.ok(actionUrl, 'registration form submits to GitHub');
      const action = new URL(actionUrl);
      assert.equal(action.origin, 'https://github.com');
      assert.equal(action.pathname, '/organizations/billing-fixture/settings/apps/new');
      const state = action.searchParams.get('state');
      assert.ok(state, 'GitHub App registration carries pending state');
      return state;
    }
    const callback = state => registerPath + '?' + new URLSearchParams({ state, code: 'fixture-code' });
    function redirectTo(response, destination) {
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), destination);
    }

    const bootstrapState = await start(bootstrap);
    redirectTo(await bootstrap(registerPath + '?' + new URLSearchParams({ state: bootstrapState, error: 'access_denied' })), canceled);

    const invitedState = await start(promoted.request);
    for (const { request } of [viewer, admin]) {
      assert.equal((await connect(request)).status, 403);
      assert.equal((await request(callback(invitedState))).status, 403);
    }
    redirectTo(await bootstrap(callback(invitedState)), failed);
    redirectTo(await newOwnerSession(callback(invitedState)), failed);
    redirectTo(await promoted.request(callback(invitedState), { host: 'https://other-fixture.example' }), failed);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_requests').first('count'), 0);

    const registered = await promoted.request(callback(invitedState));
    assert.equal(registered.status, 303);
    const install = new URL(registered.headers.get('location'));
    assert.equal(install.origin, 'https://github.com');
    assert.equal(install.pathname, '/apps/billing-fixture/installations/new');
    const installationState = install.searchParams.get('state');
    assert.ok(installationState);
    const installationCallback = installPath + '?' + new URLSearchParams({ state: installationState, error: 'access_denied' });
    redirectTo(await newOwnerSession(installationCallback), failed);
    redirectTo(await promoted.request(installationCallback), canceled);
    redirectTo(await promoted.request(callback(invitedState)), failed);

    const staleState = await start(promoted.request);
    await changeRole(promoted.id, 'owner', 'admin');
    assert.equal((await promoted.request(callback(staleState))).status, 403);
    await changeRole(promoted.id, 'admin', 'owner');
    redirectTo(await promoted.request(callback(staleState)), failed);
    assert.deepEqual((await DB.prepare('SELECT method, url FROM fixture_requests').all()).results, [
      { method: 'POST', url: 'https://api.github.com/app-manifests/fixture-code/conversions' }
    ]);

    const ownerSetup = await promoted.request(setupPath);
    assert.equal(ownerSetup.status, 200);
    assert.match(await ownerSetup.text(), /<form\b[^>]*action="\/oauth\/connect\/github"/);
    const adminSetup = await admin.request(setupPath);
    assert.equal(adminSetup.status, 200);
    const adminForm = await adminSetup.text();
    assert.match(adminForm, /<form\b[^>]*action="\?\/connect"/);
    assert.doesNotMatch(adminForm, /<form\b[^>]*action="\/oauth\/connect\/github"/);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
