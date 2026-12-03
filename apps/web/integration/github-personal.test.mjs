import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { decryptCredentials } from '../../../packages/core/src/security.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');

test('GitHub personal wizard isolates scope and only rotates tokens for the verified account', { timeout: 30_000 }, async () => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-github-personal-'));
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, { recursive: true });
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await writeFile(fixture, `
    export { default } from ${JSON.stringify('./' + basename(config.main))};
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const apiKey = request.headers.get('authorization')?.replace(/^Bearer /, '');
      const profiles = {
        'fixture-plan-denied': {login:'fixture-user', id:123},
        'fixture-initial-token': {login:'fixture-user', id:123},
        'fixture-other-account': {login:'fixture-user', id:345},
        'fixture-replacement-token': {login:'fixture-renamed', id:123}
      };
      if (url.origin !== 'https://api.github.com' || request.method !== 'GET' || !Object.hasOwn(profiles, apiKey)) {
        throw new Error('Unexpected upstream fetch in GitHub wizard test');
      }
      const { login, id } = profiles[apiKey];
      if (url.pathname === '/user') return Response.json({login,id,type:'User'});
      const billingPath = '/users/' + login + '/settings/billing';
      if (![billingPath + '/usage/summary', billingPath + '/ai_credit/usage'].includes(url.pathname)) {
        throw new Error('Unexpected GitHub billing scope');
      }
      if (apiKey === 'fixture-plan-denied') return new Response(null, {status:403});
      return Response.json({user:login,timePeriod:{
        year:Number(url.searchParams.get('year')),
        month:Number(url.searchParams.get('month')),
        day:Number(url.searchParams.get('day'))
      },usageItems:[]});
    };
  `);
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({
    root,
    workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey } }]
  });

  try {
    const base = (await server.listen()).url.origin;
    const { DB } = await server.getWorker().getEnv();
    const files = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const request = (path, init) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...init });
    const setup = await request('/setup', {
      method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' })
    });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const headers = { cookie, accept: 'text/html' };
    const wizard = '/connections/new/github';

    const org = await request(wizard, { headers });
    assert.equal(org.status, 200);
    const orgHtml = await org.text();
    assert.match(orgHtml, /action="\/oauth\/connect\/github"/);
    assert.match(orgHtml, /name="organization"[^>]+required/);
    assert.doesNotMatch(orgHtml, /name="username"/);
    const personalLink = orgHtml.match(/href="(\?scope=personal)"/)?.[1];
    assert.ok(personalLink, 'the organization wizard links to the personal scope');

    const personal = await request(wizard + personalLink, { headers });
    assert.equal(personal.status, 200);
    const personalHtml = await personal.text();
    assert.match(personalHtml, /name="username"[^>]+required/);
    assert.match(personalHtml, /name="apiKey"[^>]+required/);
    assert.match(personalHtml, /name="githubScope" value="personal"/);
    assert.doesNotMatch(personalHtml, /name="organization"|action="\/oauth\/connect\/github"/);
    const action = personalHtml.match(/action="(\?\/connect(?:&amp;|&)scope=personal)"/)?.[1];
    assert.ok(action, 'the personal form action carries its scope across the POST');
    const submit = (values, origin = base) => request(wizard + action.replace('&amp;', '&'), {
      method: 'POST', headers: { ...headers, origin }, body: new URLSearchParams(values)
    });
    const values = { label: 'My GitHub', githubScope: 'personal', username: 'fixture-user' };
    assert.equal((await submit(values, 'https://other.example')).status, 403);
    const invalid = await submit(values);
    assert.equal(invalid.status, 400);
    const invalidHtml = await invalid.text();
    assert.match(invalidHtml, /href="\?scope=personal" aria-current="page"/);
    assert.match(invalidHtml, /name="username"/);
    assert.doesNotMatch(invalidHtml, /name="organization"|action="\/oauth\/connect\/github"/);
    const planDenied = await submit({ ...values, apiKey: 'fixture-plan-denied' });
    assert.equal(planDenied.status, 403);
    const planDeniedHtml = await planDenied.text();
    assert.match(planDeniedHtml, /href="\?scope=personal" aria-current="page"/);
    assert.match(planDeniedHtml, /could not verify access to personal billing/);
    assert.doesNotMatch(planDeniedHtml, /fixture-plan-denied/);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS count FROM connections').first('count'), 0);

    const saved = await submit({ ...values, apiKey: 'fixture-initial-token' });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(await saved.text(), /fixture-initial-token/);
    const connectionId = await DB.prepare("SELECT id FROM connections WHERE provider_id='github'").first('id');
    assert.ok(connectionId);
    const readCredentials = async () => {
      const encrypted = await DB.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').bind(connectionId).first('encrypted');
      return decryptCredentials(encryptionKey, connectionId, encrypted);
    };
    assert.deepEqual(await readCredentials(), { apiKey: 'fixture-initial-token', username: 'fixture-user', githubUserId: '123' });
    assert.equal(await DB.prepare('SELECT 1 FROM outbound_oauth_grants WHERE connection_id=?').bind(connectionId).first(), null);

    const detail = '/connections/' + encodeURIComponent(connectionId);
    const detailResponse = await request(detail, { headers });
    assert.equal(detailResponse.status, 200);
    const detailHtml = await detailResponse.text();
    assert.match(detailHtml, /Personal billing/);
    assert.match(detailHtml, /action="\?\/replaceGitHubPersonal"/);
    const replace = apiKey => request(detail + '?/replaceGitHubPersonal', {
      method: 'POST', headers: { ...headers, origin: base }, body: new URLSearchParams({ apiKey })
    });
    const other = await replace('fixture-other-account');
    assert.equal(other.status, 403);
    assert.equal((await readCredentials()).apiKey, 'fixture-initial-token');
    const replacement = await replace('fixture-replacement-token');
    assert.equal(replacement.status, 200);
    assert.doesNotMatch(await replacement.text(), /fixture-replacement-token/);
    assert.deepEqual(await readCredentials(), { apiKey: 'fixture-replacement-token', username: 'fixture-renamed', githubUserId: '123' });
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
