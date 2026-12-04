import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, decryptCredentials, digestToken } from '../../../packages/core/src/security.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
const origin = 'https://example.test';

async function fixture() {
  const api = await import('../src/lib/server/github-app.ts');
  const sqlite = new DatabaseSync(':memory:');
  for (const file of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + file, import.meta.url), 'utf8'));
  }
  sqlite.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(origin);
  const session = createToken();
  sqlite.prepare('INSERT INTO sessions VALUES (?,1,?)').run(await digestToken(session), Date.now() + 60_000);
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(sql);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      first: async (key?: string) => {
        const row = stmt.get(...args);
        return key ? (row?.[key] ?? null) : (row ?? null);
      },
      run: () => ({ meta: stmt.run(...args) })
    };
  }
  const key = createToken();
  const env = {
    DB: {
      prepare,
      batch: async (statements: ReturnType<typeof prepare>[]) => {
        sqlite.exec('BEGIN');
        try {
          const results = statements.map((stmt) => stmt.run());
          sqlite.exec('COMMIT');
          return results;
        } catch (error) {
          sqlite.exec('ROLLBACK');
          throw error;
        }
      }
    },
    DATA_ENCRYPTION_KEY_V1: key
  } as unknown as Env;
  const permissions = { organization_administration: 'read', metadata: 'read' };
  let ownerId = 42;
  let ownerLogin = 'example-org';
  let billingStatus = 200;
  let summaryStatus = 200;
  const installationToken = 'ghs_27_' + 'a'.repeat(64) + '.' + 'B'.repeat(250) + '.' + '_-'.repeat(100);
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push(url.pathname);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(headers.get('x-github-api-version'), '2026-03-10');
    assert.equal(init?.redirect, 'manual');
    if (url.pathname === '/app-manifests/example-code/conversions') {
      assert.equal(init?.method, 'POST');
      assert.equal(headers.get('authorization'), null);
      return Response.json({
        id: 27, slug: 'finopsdeck-billing', pem, client_id: 'Iv1.example',
        owner: { id: ownerId, login: ownerLogin, type: 'Organization' }, permissions, events: [],
        webhook_secret: 'ignore-me', client_secret: 'ignore-me'
      });
    }
    if (url.pathname === '/organizations/'+ownerLogin+'/settings/billing/ai_credit/usage') {
      assert.equal(headers.get('authorization'), 'Bearer ' + installationToken);
      if (billingStatus !== 200) return Response.json({}, { status: billingStatus });
      return Response.json({
        organization: ownerLogin,
        timePeriod: Object.fromEntries(['year', 'month', 'day'].map((key) => [key, Number(url.searchParams.get(key))])),
        usageItems: calls.filter((path) => path.includes('ai_credit')).length === 1
          ? [] : [{ unitType: 'credits', netAmount: 1.23 }]
      });
    }
    if (url.pathname === '/organizations/'+ownerLogin+'/settings/billing/usage/summary') {
      assert.equal(headers.get('authorization'), 'Bearer ' + installationToken);
      if (summaryStatus !== 200) return Response.json({}, { status: summaryStatus });
      return Response.json({
        organization: ownerLogin,
        timePeriod: Object.fromEntries(['year','month','day'].map(key => [key,Number(url.searchParams.get(key))])),
        usageItems: [{product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:4.25}]
      });
    }
    if (url.pathname === '/organizations/'+ownerLogin+'/settings/billing/budgets') {
      assert.equal(headers.get('authorization'), 'Bearer ' + installationToken);
      return Response.json({}, {status:429,headers:{'retry-after':'120'}});
    }
    const [header, payload, signature] = (headers.get('authorization') ?? '').replace('Bearer ', '').split('.');
    assert.ok(header && payload && signature && verify('sha256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));
    assert.equal(JSON.parse(Buffer.from(payload, 'base64url').toString()).iss, 'Iv1.example');
    if (url.pathname === '/orgs/'+ownerLogin+'/installation') {
      return Response.json({ id: 123, app_id: 27, account: { id: ownerId, login: ownerLogin, type: 'Organization' }, permissions, events: [], suspended_at: null });
    }
    assert.equal(url.pathname, '/app/installations/123/access_tokens');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), { permissions: { organization_administration: 'read' } });
    return Response.json({ token: installationToken, permissions, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  };
  const register = async (reconnectId?: string, organization = reconnectId ? undefined : 'Example-Org') => {
    const start = await api.beginGitHub(env, session, origin, 'Billing', organization, reconnectId);
    const action = new URL(start.action);
    const manifest = JSON.parse(start.manifest);
    const callback = new URL(manifest.redirect_url);
    callback.searchParams.set('state', action.searchParams.get('state')!);
    callback.searchParams.set('code', 'example-code');
    return { action, manifest, callback };
  };
  const install = async (callback: URL) => {
    const location = await api.registerGitHubApp(env, session, callback, fetcher);
    assert.ok(location);
    const next = new URL(location);
    const done = new URL(origin + '/oauth/callback/github/install');
    done.searchParams.set('installation_id', '123');
    done.searchParams.set('setup_action', 'install');
    done.searchParams.set('state', next.searchParams.get('state')!);
    return { next, done };
  };
  return { api, sqlite, session, env, fetcher, key, calls, register, install, installationToken,
    changeOwner: () => { ownerId = 99; }, renameOwner: () => { ownerLogin = 'renamed-org'; }, denyAI: () => { billingStatus = 403; },
    denyBilling: () => { billingStatus = summaryStatus = 403; } };
}

test('GitHub registers a private org app, validates the installation and bills via a freshly minted token', async () => {
  const f = await fixture();
  const { action, manifest, callback } = await f.register();
  assert.equal(action.origin + action.pathname, 'https://github.com/organizations/example-org/settings/apps/new');
  assert.deepEqual(manifest.default_permissions, { organization_administration: 'read' });
  assert.equal(manifest.public, false);
  assert.equal(manifest.hook_attributes.active, false);
  assert.equal(manifest.setup_url, origin + '/oauth/callback/github/install');
  const { next, done } = await f.install(callback);
  assert.equal(next.origin + next.pathname, 'https://github.com/apps/finopsdeck-billing/installations/new');
  assert.notEqual(next.searchParams.get('state'), action.searchParams.get('state'));
  await assert.rejects(f.api.registerGitHubApp(f.env, f.session, callback, f.fetcher));
  const id = await f.api.finishGitHubInstall(f.env, f.session, done, f.fetcher);
  await assert.rejects(f.api.finishGitHubInstall(f.env, f.session, done, f.fetcher));
  const encrypted = String(f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
  assert.ok(encrypted.startsWith('v1.'));
  assert.equal(encrypted.includes('PRIVATE KEY'), false);
  const values = await decryptCredentials(f.key, id, encrypted);
  assert.equal(values.transport, 'github-app');
  assert.equal(values.organization, 'example-org');
  assert.equal(values.privateKey, pem);
  assert.equal(Object.values(values).includes('ignore-me'), false);
  assert.equal(Object.values(values).includes(f.installationToken), false);
  const asOf = '2026-12-01T23:59:59.750Z';
  const received = '2026-12-02T00:00:01.009Z';
  const {observations,error,retryAt,sources,completedDailyCostWindow} =
    await f.api.collectGitHubApp(f.env, id, encrypted, values, asOf, f.fetcher, () => received);
  assert.equal(observations[0]?.value, '1.23');
  const metered = observations.find(point => point.metricId === 'github.daily_metered_cost');
  assert.equal(metered?.value, '4.25');
  assert.equal(metered?.costEvidence?.billingAccountId, '42');
  assert.deepEqual([metered?.resourceId,metered?.observedAt],['organization-id/42',received]);
  assert.deepEqual(completedDailyCostWindow,{start:'2026-11-30',end:'2026-12-01',
    accountReceipt:{billingAccountId:'organization-id/42',observedAt:received,completeness:'complete'}});
  assert.equal(error, 'rate_limited');
  assert.ok(retryAt && retryAt > Date.now());
  assert.ok(sources?.some(source => source.id === 'usage_summary' && source.status === 'available'));
  assert.equal(f.calls.filter((path) => path.includes('access_tokens')).length, 2);
});

test('GitHub setup remains available when the organization can read metered billing but has no AI credit report access', async () => {
  const f = await fixture();
  const {done} = await f.install((await f.register()).callback);
  f.denyAI();
  const id = await f.api.finishGitHubInstall(f.env,f.session,done,f.fetcher);
  assert.equal(f.sqlite.prepare('SELECT id FROM connections').get()?.id,id);
});

test('GitHub outbound history keeps the verified organization ID on metered spend and skips current budgets', async () => {
  const f = await fixture();
  const {outboundProviders} = await import('../src/lib/server/outbound-providers.ts');
  const {done} = await f.install((await f.register()).callback);
  const id = await f.api.finishGitHubInstall(f.env,f.session,done,f.fetcher);
  const encrypted = String(f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
  const values = await decryptCredentials(f.key,id,encrypted);
  const observedAt = '2026-11-30T04:00:00.000Z';
  const previous = f.calls.length;
  const received = '2026-11-30T04:01:14.617Z';
  const waiting = Promise.withResolvers<void>();
  const summaryReturned = Promise.withResolvers<void>();
  let stamps = 0;
  const read = outboundProviders.get('github')!.collectHistory!(values,'2026-11-29',observedAt,async (input,init) => {
    const response = await f.fetcher(input,init);
    if (String(input).includes('/ai_credit/usage')) await waiting.promise;
    if (String(input).includes('/usage/summary')) setImmediate(() => summaryReturned.resolve());
    return response;
  },() => { stamps++; return received; });
  try {
    await summaryReturned.promise;
    assert.equal(stamps,1);
  } finally {
    waiting.resolve();
  }
  const page = await read;
  const spent = page.observations.find(point => point.metricId === 'github.daily_metered_cost');
  assert.deepEqual([spent?.periodStart,spent?.observedAt,spent?.costEvidence?.billingAccountId],
    ['2026-11-29T00:00:00.000Z',received,'42']);
  assert.equal(page.completedDailyCostWindow?.accountReceipt?.observedAt,received);
  assert.equal(page.observations.find(point => point.metricId === 'github.daily_net_cost')?.observedAt,received);
  assert.deepEqual(f.calls.slice(previous),[
    '/app/installations/123/access_tokens','/organizations/example-org/settings/billing/ai_credit/usage',
    '/organizations/example-org/settings/billing/usage/summary'
  ]);
});

test('GitHub rejects a wrong session, an unrelated installation, and denied billing before persisting', async () => {
  const f = await fixture();
  const { callback } = await f.register();
  await assert.rejects(f.api.registerGitHubApp(f.env, createToken(), callback, f.fetcher));
  assert.deepEqual(f.calls, []);
  const { done } = await f.install(callback);
  done.searchParams.set('installation_id', '999');
  await assert.rejects(f.api.finishGitHubInstall(f.env, f.session, done, f.fetcher));
  const valid = await f.install((await f.register()).callback);
  f.denyBilling();
  await assert.rejects(f.api.finishGitHubInstall(f.env, f.session, valid.done, f.fetcher));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM connections').get()?.count, 0);
});

test('GitHub reconnect preserves the existing grant when the org identity changes', async () => {
  const f = await fixture();
  const { done } = await f.install((await f.register()).callback);
  const id = await f.api.finishGitHubInstall(f.env, f.session, done, f.fetcher);
  const current = f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id);
  f.changeOwner();
  const { callback } = await f.register(id);
  await assert.rejects(f.api.registerGitHubApp(f.env, f.session, callback, f.fetcher));
  assert.deepEqual(f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id), current);
});

test('reconnecting a renamed GitHub organization checks its previous owner ID and uses its current login', async () => {
  const f = await fixture();
  const {done} = await f.install((await f.register()).callback);
  const id = await f.api.finishGitHubInstall(f.env,f.session,done,f.fetcher);
  f.renameOwner();
  const fresh = await f.register();
  await assert.rejects(f.api.registerGitHubApp(f.env,f.session,fresh.callback,f.fetcher),{code:'invalid_credentials'});
  const renamed = await f.register(id,'Renamed-Org');
  assert.equal(renamed.action.pathname,'/organizations/renamed-org/settings/apps/new');
  const reconnect = await f.install(renamed.callback);
  assert.equal(await f.api.finishGitHubInstall(f.env,f.session,reconnect.done,f.fetcher),id);
  const encrypted = String(f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
  const values = await decryptCredentials(f.key,id,encrypted);
  assert.deepEqual([values.accountId,values.organization],['42','renamed-org']);
  const page = await f.api.collectGitHubAppHistory(values,'2026-11-29','2026-11-30T04:00:00.000Z',f.fetcher);
  assert.equal(page.observations.find(point => point.metricId === 'github.daily_metered_cost')?.resourceId,'organization-id/42');
});
