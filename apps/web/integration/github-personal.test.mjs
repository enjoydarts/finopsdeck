import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { decryptCredentials } from '../../../packages/core/src/security.ts';
import { githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const fixtureNow = '2026-12-03T14:58:00.000Z';

test('GitHub personal wizard and saved cost evidence isolate verified accounts', { timeout: 45_000 }, async t => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-github-personal-'));
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, { recursive: true });
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await writeFile(fixture, `
    import worker from ${JSON.stringify('./' + basename(config.main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const database = new AsyncLocalStorage();
    const withDatabase = name => (event, env, ctx) => database.run(env.DB, () => worker[name](event, env, ctx));
    export default { ...worker, fetch: withDatabase('fetch'), queue: withDatabase('queue') };
    const ActualDate = Date;
    const now = ActualDate.parse(${JSON.stringify(fixtureNow)});
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      await database.getStore().prepare('INSERT INTO fixture_github_requests (path) VALUES (?)').bind(url.pathname + url.search).run();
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
        if (url.pathname.endsWith('/ai_credit/usage')) {
          usageItems = [{product:'Copilot',sku:'AI Credit',unitType:'ai-credits',netAmount:1000}];
        } else if (timePeriod.month === 11) {
          const actions = netAmount => ({product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount});
          const packages = netAmount => ({product:'Packages',sku:'packages_storage',unitType:'gb-hours',netAmount});
          if (timePeriod.day === 19) usageItems = [actions('0'),packages('0')];
          else if (timePeriod.day <= 26) usageItems = [actions('1.500000000000000001'),packages('0.5')];
          else if (timePeriod.day === 27) usageItems = [actions('500'),{...packages(undefined),grossAmount:'600'}];
          else if (timePeriod.day === 29) usageItems = [actions('11.500000000000000003'),packages('0.5'),
            {product:'Codespaces',sku:'codespaces_storage',unitType:'gb-hours',netAmount:'0'}];
          else if (timePeriod.day === 30) usageItems = [actions('-0.25'),packages('0')];
        } else {
          usageItems = [
            {product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:timePeriod.day === 1 ? 0 : 4},
            {product:'Packages',sku:'packages_storage',unitType:'gb-hours',netAmount:timePeriod.day === 1 ? 1.25 : -0.5}
          ];
        }
      }
      // Emit the exact JSON numeric tokens GitHub reports before the adapter parses them.
      const body = JSON.stringify({user:login,timePeriod,usageItems})
        .replace(/"(netAmount|grossAmount)":"(-?\\d+(?:\\.\\d+)?)"/g, '"$1":$2');
      return new Response(body, { headers: { 'content-type':'application/json' } });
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
    await DB.prepare('CREATE TABLE fixture_github_requests (path TEXT NOT NULL)').run();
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
    await t.test('saved GitHub personal reports support daily anomalies across REST, MCP and Costs',
      () => assertCostAnomalies(DB, request, cookie, base));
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

async function assertCostAnomalies(db, request, cookie, origin) {
  const label = 'Personal product comparison';
  const connectionId = await db.prepare('SELECT id FROM connections WHERE label=?').bind(label).first('id');
  const candidate = '2026-11-29';
  const zero = '2026-11-19';
  const partial = '2026-11-27';
  const empty = '2026-11-28';
  const missing = '2026-11-18';
  const adjustment = '2026-11-30';

  const progress = db.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(connectionId);
  for (let day=19;day<=30;day++) {
    const date = '2026-11-' + day;
    const history = await request('/connections/'+connectionId+'?/history', {
      method:'POST', headers:{cookie,origin,accept:'application/json','x-sveltekit-action':'true'},
      body:new URLSearchParams({from:date,to:date})
    });
    assert.equal(history.status,200,date);
    assert.equal((await history.json()).type,'success',date);
    let latest;
    for (let attempt=0;attempt<60;attempt++) {
      latest = await progress.first();
      if (latest?.status !== 'pending') break;
      await delay(100);
    }
    assert.deepEqual(latest,{status:'completed',last_error:null},date);
  }

  const organizationId = 'e1000000-0000-4000-8000-000000000003';
  const organizationResource = 'organization/fixture-org';
  const organizationMetric = 'github.daily_metered_cost';
  const start = candidate+'T00:00:00.000Z';
  const end = '2026-11-30T00:00:00.000Z';
  assert.equal(await db.prepare(`SELECT value FROM observations WHERE connection_id=? AND period_start=?
    AND metric_id='github.daily_ai_credit_cost'`).bind(connectionId,start).first('value'),'1000');
  await db.batch([
    db.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'github','Synthetic organization','connected',?,?)`)
      .bind(organizationId,fixtureNow,Date.parse(fixtureNow)+86_400_000),
    db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,metric_id,grain,scope,reported_cost,completeness,observed_at)
      VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,?,'daily','account','2000','complete',?)`)
      .bind(organizationId,JSON.stringify([organizationMetric,organizationResource,'USD',start,end]),
        'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization',
        await accountKey('github',organizationResource),start,end,organizationMetric,fixtureNow)
  ]);

  const args = {provider:'github',connectionId,date:candidate};
  const anomalyPath = '/api/v1/cost-anomalies';
  const openapi = JSON.parse(await readFile(new URL('../../../docs/openapi.json',import.meta.url),'utf8'));
  const schema = openapi.paths[anomalyPath].get.responses['200'].content['application/json'].schema;
  const validate = new AjvJsonSchemaValidator().getValidator({...schema,components:openapi.components});
  const api = selection => anomalyPath+'?'+new URLSearchParams(selection);
  const read = async (selection = args) => {
    const response = await request(api(selection),{headers:{cookie,accept:'application/json'}});
    if (response.status !== 200) assert.equal(response.status,200,await response.text());
    const payload = await response.json();
    const checked = validate(payload);
    assert.ok(checked.valid,checked.errorMessage);
    return payload.data;
  };
  const mcp = async selection => {
    const response = await request('/mcp',{method:'POST',
      headers:{cookie,origin,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',
        params:{name:'get_cost_anomalies',arguments:selection}})});
    assert.equal(response.status,200);
    return (await response.json()).result;
  };
  const reviewPath = (date = candidate) => '/costs?'+new URLSearchParams({
    githubAnomaly:'1',githubConnection:connectionId,githubDate:date
  })+'#github-cost-anomaly-title';
  const browser = async path => {
    const response = await request(path,{headers:{cookie,accept:'text/html'}});
    assert.equal(response.status,200,path);
    return response.text();
  };
  const savedState = async () => (await db.batch([
    db.prepare('SELECT count(*) AS count FROM fixture_github_requests'),
    db.prepare('SELECT * FROM queue_budget ORDER BY day'),
    progress,
    db.prepare('SELECT * FROM cost_records WHERE connection_id=? ORDER BY source_record_key').bind(connectionId),
    db.prepare('SELECT * FROM github_cost_product_receipts WHERE connection_id=? ORDER BY source_record_key').bind(connectionId),
    db.prepare('SELECT count(*) AS count FROM cost_anomaly_incidents'),
    db.prepare('SELECT count(*) AS count FROM notification_outbox')
  ])).map(result => result.results);
  const before = await savedState();
  const {series,...report} = await read();
  assert.deepEqual(report,{provider:'github',date:candidate,sourceRef:githubPersonalSummaryUrl,
    state:'assessed',connection:{id:connectionId,label}});
  assert.equal(series.length,1);
  const [account] = series;
  assert.equal(account.receiptState,'comparable');
  assert.equal(account.observedAt,fixtureNow);
  assert.deepEqual(account.assessment,{
    date:candidate,currency:'USD',kind:'spike',reason:'thresholds_exceeded',
    thresholds:{minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000},
    observed:'12.000000000000000003',expected:'2.000000000000000001',delta:'10.000000000000000002',mad:'0',
    baseline:{start:'2026-11-01',end:candidate,usableDays:8},
    evidence:[{date:candidate,amount:'12.000000000000000003'}]
  });
  assert.deepEqual(account.readings.map(({date,amount})=>[date,amount]),[
    [zero,'0'],
    ...[20,21,22,23,24,25,26].map(day=>['2026-11-'+day,'2.000000000000000001']),
    [candidate,'12.000000000000000003']
  ]);
  assert.equal(account.details.state,'ready');
  const {products} = account.details;
  assert.deepEqual([products.present,products.comparable,products.anomalous],[3,2,1]);
  assert.deepEqual(products.findings.map(({id,label,assessment})=>[id,label,assessment.kind,assessment.delta]),
    [['product/actions','Actions','spike','10.000000000000000002']]);
  assert.deepEqual((await mcp(args)).structuredContent.data,{...report,series});

  const [negative] = (await read({...args,date:adjustment})).series;
  assert.equal(negative.receiptState,'adjustment');
  assert.equal(negative.assessment.reason,'excluded_adjustment');
  for (const [date,state,observed,reason] of [
    [zero,'comparable','0','insufficient_baseline'],
    [partial,'partial',null,'missing_candidate'],
    [empty,'empty',null,'missing_candidate'],
    [missing,'missing',null,'missing_candidate']
  ]) {
    const [day] = (await read({...args,date})).series;
    assert.deepEqual([day.receiptState,day.assessment.observed,day.assessment.reason],[state,observed,reason],date);
  }
  const organization = await read({...args,connectionId:organizationId});
  assert.equal(organization.state,'no_connection');
  assert.deepEqual(organization.series,[]);
  const fallback = await read({provider:'github',connectionId});
  assert.equal(fallback.date,'2026-12-02');
  assert.deepEqual(fallback,await read({...args,date:'2026-12-02'}));
  assert.equal((await request(api(args))).status,401);
  const invalid = {...args,date:'2026-12-03'};
  assert.equal((await request(api(invalid),{headers:{cookie,accept:'application/json'}})).status,400);
  assert.equal((await mcp(invalid)).isError,true);

  const unopened = await browser('/costs');
  const launcher = unopened.match(/<a\b[^>]*data-github-anomaly-link[^>]*>/)?.[0];
  assert.match(launcher ?? '',/data-sveltekit-preload-data="false"/);
  const href = launcher.match(/\bhref="([^"]+)"/)?.[1];
  assert.ok(href);
  const launchUrl = new URL(href.replaceAll('&amp;','&'),new URL('/costs',origin));
  assert.equal(launchUrl.pathname,'/costs');
  assert.equal(launchUrl.searchParams.get('githubAnomaly'),'1');
  assert.equal(launchUrl.hash,'#github-cost-anomaly-title');
  assert.doesNotMatch(unopened,/data-github-cost-anomaly=/);
  const html = await browser(reviewPath());
  assert.match(html,/id="github-cost-anomaly-title"/);
  assert.match(html,/data-github-cost-anomaly="assessed"/);
  assert.match(html,/data-github-anomaly-receipt="comparable"/);
  assert.match(html,/data-github-anomaly-reason="thresholds_exceeded"/);
  assert.match(html,/data-github-anomaly-readings/);
  assert.match(html,/data-github-anomaly-details="ready"/);
  assert.match(html,/data-github-anomaly-product="product\/actions"/);
  assert.match(html,/12\.000000000000000003/);
  assert.match(await browser(reviewPath(empty)),/data-github-anomaly-receipt="empty"/);
  assert.deepEqual(await savedState(),before);

  const mismatch = await db.prepare(`UPDATE github_cost_product_receipts SET details=?
    WHERE connection_id=? AND source_record_key IN (SELECT source_record_key FROM cost_records
      WHERE connection_id=? AND charge_period_start='2026-11-26T00:00:00.000Z')`)
    .bind(JSON.stringify([['product/actions','Actions','999']]),connectionId,connectionId).run();
  assert.equal(mismatch.meta.changes,1);
  const [unreconciled] = (await read()).series;
  assert.deepEqual(unreconciled.assessment,account.assessment);
  assert.deepEqual(unreconciled.details,{state:'unavailable',products:null});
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
