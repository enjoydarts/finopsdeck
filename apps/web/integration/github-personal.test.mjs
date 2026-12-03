import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { decryptCredentials } from '../../../packages/core/src/security.ts';
import { githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');

test('GitHub personal wizard and cost comparisons isolate verified accounts', { timeout: 30_000 }, async () => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-github-personal-'));
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, { recursive: true });
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await writeFile(fixture, `
    export { default } from ${JSON.stringify('./' + basename(config.main))};
    const ActualDate = Date;
    const offset = ActualDate.parse('2026-12-03T14:58:00.000Z') - ${Date.now()};
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [ActualDate.now() + offset])); }
      static now() { return ActualDate.now() + offset; }
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const apiKey = request.headers.get('authorization')?.replace(/^Bearer /, '');
      const profiles = {
        'fixture-plan-denied': {login:'fixture-user', id:123},
        'fixture-initial-token': {login:'fixture-user', id:123},
        'fixture-other-account': {login:'fixture-user', id:345},
        'fixture-replacement-token': {login:'fixture-renamed', id:123},
        'fixture-comparison-token': {login:'fixture-comparison', id:678}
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
      const timePeriod = {
        year:Number(url.searchParams.get('year')),
        month:Number(url.searchParams.get('month')),
        day:Number(url.searchParams.get('day'))
      };
      let usageItems = [];
      if (apiKey === 'fixture-comparison-token') {
        usageItems = url.pathname.endsWith('/ai_credit/usage')
          ? [{product:'Copilot',sku:'AI Credit',unitType:'ai-credits',netAmount:1000}]
          : [
            {product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:timePeriod.day === 1 ? 0 : 4},
            {product:'Packages',sku:'packages_storage',unitType:'gb-hours',netAmount:timePeriod.day === 1 ? 1.25 : -0.5}
          ];
      }
      return Response.json({user:login,timePeriod,usageItems});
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

    await assertBillingCoverage(DB, request, cookie, connectionId, base);
    const comparable = await submit({label:'Personal product comparison',githubScope:'personal',
      username:'fixture-comparison',apiKey:'fixture-comparison-token'});
    assert.equal(comparable.status,200);
    await assertCostChanges(DB, request, cookie, base);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function assertBillingCoverage(db, request, cookie, connectionId, origin) {
  const payer = 'user/123';
  const otherPayer = 'user/345';
  const receiptConnection = 'e1000000-0000-4000-8000-000000000001';
  const otherConnection = 'e1000000-0000-4000-8000-000000000002';
  const metric = 'github.daily_metered_cost';
  const start = '2026-11-29T00:00:00.000Z';
  const end = '2026-11-30T00:00:00.000Z';
  const firstRead = '2026-11-30T01:00:00.000Z';
  const emptyRead = '2026-11-30T02:00:00.000Z';
  const zeroRead = '2026-11-30T03:00:00.000Z';
  const firstAmount = '9.00000000000000001';
  const otherAmount = '7.25';

  const newConnection = db.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?,'github',?,'connected',?,?)`);
  await db.batch([
    newConnection.bind(receiptConnection, 'Second connection for the same GitHub payer', start, Date.now() + 3600000),
    newConnection.bind(otherConnection, 'Different GitHub payer', start, Date.now() + 3600000)
  ]);
  const record = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,reported_cost,
      completeness,observed_at)
    VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account',?,?,?)
    ON CONFLICT (connection_id,source_record_key) DO UPDATE
      SET reported_cost=excluded.reported_cost,observed_at=excluded.observed_at`);
  const recordFor = async (id, resource, value, observedAt) => {
    const billingAccountKey = await accountKey('github',resource);
    const version = value === null ? 'github/personal-absence' : 'github/1';
    const sourceKey = JSON.stringify(value === null
      ? [version,billingAccountKey,start] : [metric,resource,'USD',start,end]);
    return record.bind(id, sourceKey, version, githubPersonalSummaryUrl, billingAccountKey,
      start, end, value === null ? resource : null, metric, value, value === null ? 'unknown' : 'complete', observedAt);
  };
  const reading = (table, current = '') => db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,
      currency,source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,?,?,'cost',?,'money','USD','api','actual','account','complete',?,?,?) ${current}`);
  const observation = reading('observations');
  const current = reading('metric_current', `ON CONFLICT (connection_id,resource_id,metric_id,currency)
    DO UPDATE SET value=excluded.value,observed_at=excluded.observed_at,period_start=excluded.period_start,period_end=excluded.period_end`);
  const writeTotal = async (id, resource, value, observedAt) => {
    const fields = [id, resource, metric, value, observedAt, start, end];
    await db.batch([observation.bind(...fields), current.bind(...fields), await recordFor(id,resource,value,observedAt)]);
  };
  await writeTotal(connectionId,payer,firstAmount,firstRead);
  await writeTotal(otherConnection,otherPayer,otherAmount,firstRead);

  const from = '2026-11-30';
  const to = '2026-12-01';
  const json = async (path, args) => {
    const response = await request(path + '?' + new URLSearchParams(args), { headers: { cookie, accept: 'application/json' } });
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  const totals = rows => rows.filter(row => row.metricId === metric).map(row => [row.resourceId,row.value,row.observedAt]);
  const readCurrent = id => json('/api/v1/costs',{ connectionId:id }).then(totals);
  const readHistory = () => json('/api/v1/costs',{ connectionId, from, to }).then(totals);
  const readRaw = () => json('/api/v1/exports',{ connectionId, from, to }).then(totals);
  const readMcpHistory = async () => {
    const response = await request('/mcp', {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name:'get_cost_history',arguments:{connectionId,metricId:metric,from,to}}})
    });
    assert.equal(response.status,200);
    return totals((await response.json()).result.structuredContent.data);
  };

  const original = [payer,firstAmount,firstRead];
  assert.deepEqual(await readCurrent(connectionId),[original]);
  assert.deepEqual(await readHistory(),[original]);

  // A receipt from another connection for the same payer leaves only the raw evidence.
  await (await recordFor(receiptConnection,payer,null,emptyRead)).run();
  assert.deepEqual(await readCurrent(connectionId),[]);
  assert.deepEqual(await readHistory(),[]);
  assert.deepEqual(await readMcpHistory(),[]);
  assert.deepEqual(await readRaw(),[original]);
  assert.deepEqual(await readCurrent(otherConnection),[[otherPayer,otherAmount,firstRead]]);

  await writeTotal(connectionId,payer,'0',zeroRead);
  const zero = [payer,'0',zeroRead];
  assert.deepEqual(await readCurrent(connectionId),[zero]);
  assert.deepEqual(await readHistory(),[zero]);
  assert.deepEqual(await readMcpHistory(),[zero]);
  assert.deepEqual(await readRaw(),[zero,original]);
}

async function assertCostChanges(db, request, cookie, origin) {
  const connectionId = await db.prepare("SELECT id FROM connections WHERE label='Personal product comparison'").first('id');
  assert.ok(connectionId);
  const receipts = db.prepare(`SELECT m.reported_cost AS amount FROM cost_records m JOIN github_cost_product_receipts p
    ON p.connection_id=m.connection_id AND p.source_record_key=m.source_record_key AND p.observed_at=m.observed_at
    WHERE m.connection_id=? ORDER BY m.charge_period_start`).bind(connectionId);
  async function waitForReceipts(count) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const {results} = await receipts.all();
      if (results.length === count) return results.map(({amount})=>amount);
      await delay(100);
    }
    assert.fail('GitHub personal products were not stored for ' + count + ' closed days');
  }
  assert.deepEqual(await waitForReceipts(1),['3.5']);
  const history = await request('/connections/'+connectionId+'?/history',{
    method:'POST',headers:{cookie,origin,accept:'text/html'},
    body:new URLSearchParams({from:'2026-12-01',to:'2026-12-01'})
  });
  assert.equal(history.status,200);
  assert.deepEqual(await waitForReceipts(2),['1.25','3.5']);

  const api = '/api/v1/cost-changes?provider=github&period=day';
  const scope = '&connectionId='+connectionId;
  const jsonHeaders = {cookie,accept:'application/json'};
  const unscoped = await request(api,{headers:jsonHeaders});
  assert.equal(unscoped.status,200);
  assert.equal((await unscoped.json()).data.state,'ambiguous_scope');
  const read = async () => {
    const response = await request(api+scope,{headers:jsonHeaders});
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  const data = await read();
  assert.equal(data.state,'ready');
  const [comparison] = data.comparisons;
  assert.deepEqual([comparison.currency,comparison.previous,comparison.current,comparison.delta],['USD','1.25','3.5','2.25']);
  assert.deepEqual(comparison.services.items.map(({label,previous,current,delta})=>[label,previous,current,delta]),
    [['Actions','0','4','4'],['Packages','1.25','-0.5','-1.75']]);
  assert.deepEqual(comparison.services.residual,{previous:'0',current:'0',delta:'0'});

  const mcp = await request('/mcp',{method:'POST',
    headers:{cookie,origin,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',
      params:{name:'get_cost_changes',arguments:{provider:'github',period:'day',connectionId}}})});
  assert.equal(mcp.status,200);
  assert.deepEqual((await mcp.json()).result.structuredContent.data,data);
  const page = await request('/costs/changes?provider=github&period=day'+scope,{headers:{cookie,accept:'text/html'}});
  assert.equal(page.status,200);
  const html = await page.text();
  assert.match(html,/name="connectionId"/);
  assert.match(html,/Actions/);
  assert.match(html,/Packages/);
  const invalid = await request('/costs/changes?provider=github&period=day'+scope+'&connectionId=invalid',
    {headers:{cookie,accept:'text/html'}});
  assert.equal(invalid.status,200);
  const invalidHtml = await invalid.text();
  assert.match(invalidHtml,/Check the submitted values and try again/);
  assert.doesNotMatch(invalidHtml,/data-cost-change-focus|<th scope="row">Actions/);

  await db.prepare(`DELETE FROM github_cost_product_receipts WHERE connection_id=? AND source_record_key IN (
    SELECT source_record_key FROM cost_records WHERE connection_id=? AND charge_period_start='2026-12-01T00:00:00.000Z')`)
    .bind(connectionId,connectionId).run();
  const [{delta,services}] = (await read()).comparisons;
  assert.equal(delta,'2.25');
  assert.deepEqual(services.items,[]);
}
