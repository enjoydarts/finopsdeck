import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { subtractDecimal } from '../../../packages/pricing/src/decimal.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const origin = 'https://finopsdeck-fixture.example';
const slack = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/github-organization-cost';
const metric = 'github.daily_metered_cost';
const organization = 'organization-id/123';
const day = '2026-12-02';
const yesterday = '2026-12-01';
const start = day + 'T00:00:00.000Z';
const end = '2026-12-03T00:00:00.000Z';
const initialAt = '2026-12-03T14:00:00.000Z';
const initialReceipt = '2026-12-03T14:00:01.200Z';
const exactAmount = '7654.321000000000000003';
const amountRows = (netAmount, offset = '0') => [
  {product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount},
  {product:'Packages',sku:'packages_storage',unitType:'gb-hours',netAmount:offset}
];
const pricedRows = (netAmount, offset, pricePerUnit, discountAmount) => {
  const [actions,packages] = amountRows(netAmount,offset);
  return [{...actions,grossQuantity:1,pricePerUnit,grossAmount:pricePerUnit,discountAmount},packages];
};
const token = () => randomBytes(32).toString('base64url');

function fixtureWorker(main, pem) {
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.now ?? ActualDate.now(); }
    };
    const databasesWithClock = new WeakSet();
    const clocked = name => async (event, env, ctx) => {
      const db = env.DB;
      if (!databasesWithClock.has(db)) {
        const prepare = db.prepare.bind(db);
        db.prepare = sql => prepare(sql.includes('INSERT INTO utc_forecast_samples') ? sql.replaceAll(
          "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
          "(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',now/1000.0,'unixepoch') FROM fixture_clock)"
        ) : sql);
        databasesWithClock.add(db);
      }
      const { now, receipt } = await env.DB.prepare('SELECT now,receipt FROM fixture_clock').first();
      if (name === 'fetch') {
        const url = new URL(event.url);
        event = new Request(new URL(url.pathname + url.search, ${JSON.stringify(origin)}), event);
      }
      return context.run({db:env.DB,now,receipt,queue:name === 'queue'}, () => worker[name](event,env,ctx));
    };
    export default { ...worker, fetch:clocked('fetch'), queue:clocked('queue'), scheduled:clocked('scheduled') };

    const apps = {
      'fixture-original': {id:201,installation:301},
      'fixture-renamed': {id:202,installation:302},
      'fixture-peer': {id:203,installation:303}
    };
    const permissions = {organization_administration:'read',metadata:'read'};
    const account = login => ({login,id:123,type:'Organization'});
    globalThis.fetch = async (input, init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      const path = url.pathname;
      const store = context.getStore();
      if (url.href === ${JSON.stringify(slack)} && request.method === 'POST') {
        const {text} = await request.json();
        if (typeof text !== 'string') throw new Error('Fixture notification is missing text');
        await store.db.prepare('INSERT INTO fixture_deliveries VALUES (?)').bind(text).run();
        return new Response('ok');
      }
      if (url.origin !== 'https://api.github.com') throw new Error('Unexpected fixture upstream origin');
      await store.db.prepare('INSERT INTO fixture_requests VALUES (?,?)').bind(request.method,path+url.search).run();
      const authorization = request.headers.get('authorization');
      const parts = path.split('/');
      const login = parts[2];
      const app = apps[login];
      if (request.method === 'POST' && parts[1] === 'app-manifests' && parts[3] === 'conversions' && app) {
        return Response.json({id:app.id,slug:login,client_id:'client-'+app.id,pem:${JSON.stringify(pem)},
          owner:account(login),permissions,events:[]});
      }
      const appJwt = app => {
        try {
          const payload = authorization.split('.')[1];
          return authorization.startsWith('Bearer ') && JSON.parse(atob(payload.replaceAll('-','+').replaceAll('_','/'))).iss === 'client-'+app.id;
        } catch { return false; }
      };
      if (request.method === 'GET' && parts[1] === 'orgs' && parts[3] === 'installation' && app && appJwt(app)) {
        return Response.json({id:app.installation,app_id:app.id,account:account(login),suspended_at:null,permissions,events:[]});
      }
      if (request.method === 'POST' && parts[1] === 'app' && parts[2] === 'installations' && parts[4] === 'access_tokens') {
        const found = Object.entries(apps).find(([,entry]) => String(entry.installation) === parts[3]);
        if (found && appJwt(found[1])) return Response.json({token:'ghs_'+found[0],
          expires_at:new Date(Date.now()+3_600_000).toISOString(),permissions});
      }
      if (request.method === 'GET' && path === '/user' && authorization === 'Bearer fixture-personal-token') {
        return Response.json({login:'fixture-individual',id:123,type:'User'});
      }
      const personal = login === 'fixture-individual' && parts[1] === 'users' && authorization === 'Bearer fixture-personal-token';
      const org = app && parts[1] === 'organizations' && authorization === 'Bearer ghs_'+login;
      if (request.method !== 'GET' || !personal && !org || parts[3] !== 'settings' || parts[4] !== 'billing') {
        throw new Error('Unexpected GitHub fixture request '+request.method+' '+path);
      }
      if (org && parts[5] === 'budgets') return Response.json({budgets:[{id:'metered-budget',
        budget_amount:500,budget_product_skus:['actions_linux'],budget_type:'SkuPricing',prevent_further_usage:false}],
        total_count:1,has_next_page:false});
      const timePeriod = {year:Number(url.searchParams.get('year')),month:Number(url.searchParams.get('month')),
        day:Number(url.searchParams.get('day'))};
      const date = [timePeriod.year,String(timePeriod.month).padStart(2,'0'),String(timePeriod.day).padStart(2,'0')].join('-');
      if (org && parts[5] === 'usage' && parts.length === 6) {
        const saved = await store.db.prepare('SELECT response FROM fixture_repository_reports WHERE login=? AND date=?')
          .bind(login,date).first('response');
        if (!saved) throw new Error('Unexpected fixture repository report date');
        return new Response(saved,{headers:{'content-type':'application/json'}});
      }
      let usageItems;
      let reportedLogin = login;
      if (parts[5] === 'ai_credit' && parts[6] === 'usage') {
        usageItems = [{product:'Copilot',sku:'AI Credit',unitType:personal?'ai-credits':'credits',netAmount:99}];
      } else if (parts[5] === 'usage' && parts[6] === 'summary') {
        const saved = await store.db.prepare('SELECT items FROM fixture_summaries WHERE login=? AND date=?').bind(login,date).first('items');
        if (store.queue) store.now = store.receipt;
        const payload = saved ? JSON.parse(saved) : [];
        if (payload.status) return new Response(null,{status:payload.status});
        usageItems = Array.isArray(payload) ? payload : payload.usageItems;
        reportedLogin = payload.reportedLogin ?? login;
      } else throw new Error('Unexpected fixture billing path '+path);
      const body = JSON.stringify({[personal?'user':'organization']:reportedLogin,timePeriod,usageItems})
        .replace(/"(netAmount|grossAmount|pricePerUnit|discountAmount)":"(-?\\d+(?:\\.\\d+)?)"/g,'"$1":$2');
      return new Response(body,{headers:{'content-type':'application/json'}});
    };
  `;
}

test('GitHub App queues retain and retire exact organization receipts across verified app installations', {timeout:120_000}, async () => {
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-github-organization-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const setupToken = token();
  const {privateKey} = generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},
    publicKeyEncoding:{type:'spki',format:'pem'}});
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle,'github-fixture.mjs');
  await writeFile(fixture,fixtureWorker(config.main,privateKey));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const {DB} = await worker.getEnv();
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_clock (now INTEGER NOT NULL, receipt INTEGER NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_requests (method TEXT NOT NULL, path TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_deliveries (message TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_summaries (login TEXT, date TEXT, items TEXT, PRIMARY KEY (login,date))'),
      DB.prepare('CREATE TABLE fixture_repository_reports (login TEXT, date TEXT, response TEXT, PRIMARY KEY (login,date))'),
      DB.prepare('INSERT INTO fixture_clock VALUES (?,?)').bind(Date.parse(initialAt),Date.parse(initialReceipt))
    ]);
    const request = (path,init) => server.fetch(new URL(path,base).href,{redirect:'manual',...init});
    const setup = await request('/setup',{method:'POST',headers:{origin,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const html = {cookie,accept:'text/html'};
    const post = (path,fields) => request(path,{method:'POST',headers:{...html,origin},body:new URLSearchParams(fields)});
    const first = (sql,...args) => DB.prepare(sql).bind(...args).first();
    const all = async (sql,...args) => (await DB.prepare(sql).bind(...args).all()).results;
    const writeSummary = (login,date,payload) => DB.prepare('INSERT OR REPLACE INTO fixture_summaries VALUES (?,?,?)')
      .bind(login,date,JSON.stringify(payload)).run();
    const setClock = (now,receipt=now) => DB.prepare('UPDATE fixture_clock SET now=?,receipt=?').bind(Date.parse(now),Date.parse(receipt)).run();

    async function waitFor(read,done) {
      let result;
      for (let attempt=0;attempt<100;attempt++) {
        result = await read();
        if (done(result)) return result;
        await delay(100);
      }
      assert.fail('Queue processing did not finish: '+JSON.stringify(result));
    }
    function snapshot(id,at) {
      return waitFor(()=>first('SELECT status,last_error,last_collected_at FROM connections WHERE id=? AND lease_token IS NULL',id),
        row=>row?.last_collected_at===at && row.status==='connected');
    }
    async function connect(login,installation,at,reconnectId) {
      const started = await post('/oauth/connect/github',{label:'Billing fixture '+login,organization:login,
        ...(reconnectId ? {connectionId:reconnectId} : {})});
      assert.equal(started.status,200);
      const form = await started.text();
      const action = new URL(form.match(/<form method="post" action="([^"]+)"/)?.[1]);
      assert.equal(action.pathname,'/organizations/'+login+'/settings/apps/new');
      const registered = await request('/oauth/callback/github/register?'+new URLSearchParams({
        state:action.searchParams.get('state'),code:login}),{headers:html});
      assert.equal(registered.status,303);
      const install = new URL(registered.headers.get('location'));
      assert.equal(install.pathname,'/apps/'+login+'/installations/new');
      const finished = await request('/oauth/callback/github/install?'+new URLSearchParams({
        state:install.searchParams.get('state'),installation_id:String(installation),setup_action:'install'}),{headers:html});
      assert.equal(finished.status,303);
      const path = finished.headers.get('location');
      assert.match(path,/^\/connections\/[0-9a-f-]{36}$/);
      const id = path.split('/').at(-1);
      if (reconnectId) assert.equal(id,reconnectId);
      await snapshot(id,at);
      return id;
    }

    async function backfill(id,date,now,receipt=now,expectedError=null) {
      await setClock(now,receipt);
      const response = await post('/connections/'+id+'?/history',{from:date,to:date});
      assert.equal(response.status,200,await response.text());
      const progress = await waitFor(()=>first('SELECT status,last_error FROM connection_backfills WHERE connection_id=?',id),
        row=>row && row.status!=='pending');
      assert.deepEqual(progress,{status:'completed',last_error:expectedError});
    }
    async function getJson(path,params) {
      const response = await request(path+'?'+new URLSearchParams(params),{headers:{cookie,accept:'application/json'}});
      assert.equal(response.status,200);
      return (await response.json()).data;
    }
    async function browser(path) {
      const response = await request(path,{headers:html});
      assert.equal(response.status,200,path);
      return await response.text();
    }
    const charge = (id,date) => first(`SELECT source_record_key AS sourceKey,billing_account_key AS payer,reported_cost AS amount,
      observed_at AS observedAt,source_ref AS sourceRef,billed_cost AS billed,effective_cost AS effective,list_cost AS list,
      contracted_cost AS contracted FROM cost_records WHERE connection_id=? AND metric_id=? AND charge_period_start=?
      AND mapping_version='github/1'`,id,metric,date+'T00:00:00.000Z');
    const details = (id,key) => first(`SELECT observed_at AS observedAt,details FROM github_cost_product_receipts
      WHERE connection_id=? AND source_record_key=?`,id,key);
    const values = rows => rows.filter(row=>row.metricId===metric && row.periodStart===start)
      .map(row=>[row.resourceId,row.value,row.observedAt]);
    const observedRange = {from:'2026-12-03',to:'2026-12-04'};
    const history = id => getJson('/api/v1/costs',{connectionId:id,...observedRange}).then(values);
    const raw = id => getJson('/api/v1/exports',{connectionId:id,...observedRange}).then(values);
    const current = id => getJson('/api/v1/costs',{connectionId:id}).then(values);
    const report = connectionId => getJson('/api/v1/cost-changes',{provider:'github',period:'day',
      ...(connectionId ? {connectionId} : {})});
    const anomaly = (connectionId,date=day) => getJson('/api/v1/cost-anomalies',{provider:'github',date,
      ...(connectionId ? {connectionId} : {})});
    const requests = async () => (await all('SELECT method,path FROM fixture_requests ORDER BY rowid')).map(row=>row.method+' '+row.path);

    const currentRows = pricedRows('7655.321000000000000003','-1','7655.321000000000000003','0');
    await writeSummary('fixture-original',day,currentRows);
    const primary = await connect('fixture-original',301,initialAt);
    const key = JSON.stringify([metric,organization,'USD',start,end]);
    const payer = await accountKey('github','123');
    assert.deepEqual(await charge(primary,day),{sourceKey:key,payer,amount:exactAmount,observedAt:initialReceipt,
      sourceRef:'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization',
      billed:null,effective:null,list:null,contracted:null});
    const product = await details(primary,key);
    assert.equal(product?.observedAt,initialReceipt);
    assert.deepEqual(JSON.parse(product.details),[
      ['product/actions','Actions','7655.321000000000000003'],['product/packages','Packages','-1']
    ]);
    const snapshotPaths = (await requests()).slice(5).sort();
    assert.deepEqual(snapshotPaths,[
      'GET /organizations/fixture-original/settings/billing/ai_credit/usage?year=2026&month=12&day=2',
      'GET /organizations/fixture-original/settings/billing/budgets?per_page=100&page=1',
      'GET /organizations/fixture-original/settings/billing/usage/summary?year=2026&month=12&day=2',
      'POST /app/installations/301/access_tokens'
    ]);
    assert.deepEqual(await current(primary),[[organization,exactAmount,initialReceipt]]);
    const metrics = await getJson('/api/v1/costs',{connectionId:primary});
    assert.deepEqual(metrics.filter(row=>row.metricId==='github.daily_ai_credit_cost').map(row=>[row.resourceId,row.value]),
      [['organization/fixture-original','99']]);
    assert.deepEqual(await first(`SELECT resource_id AS resourceId,value FROM metric_current
      WHERE connection_id=? AND metric_id='github.soft_budget'`,primary),
      {resourceId:'organization/fixture-original/budget/metered-budget',value:'500'});
    const dashboard = '/dashboards/github?connection='+primary;
    const billing = '/connections/'+primary+'?view=billing';
    assert.match(await browser(dashboard),/7,654\.32/);
    assert.match(await browser(billing),/7,654\.32/);
    const connections = await browser('/connections');
    const reconnectForm = connections.match(/<form\b[^>]*action="\/oauth\/connect\/github"[^>]*>[\s\S]*?<\/form>/)?.[0];
    assert.match(reconnectForm ?? '',/name="organization"/);

    const previousAt = '2026-12-03T14:05:00.000Z';
    const previousReceipt = '2026-12-03T14:05:01.300Z';
    await writeSummary('fixture-original',yesterday,pricedRows('2','0.25','3','1'));
    const before = (await requests()).length;
    await backfill(primary,yesterday,previousAt,previousReceipt);
    assert.deepEqual((await requests()).slice(before).sort(),[
      'GET /organizations/fixture-original/settings/billing/ai_credit/usage?year=2026&month=12&day=1',
      'GET /organizations/fixture-original/settings/billing/usage/summary?year=2026&month=12&day=1',
      'POST /app/installations/301/access_tokens'
    ]);
    const previous = await charge(primary,yesterday);
    assert.deepEqual([previous.amount,previous.observedAt],['2.25',previousReceipt]);
    const skuReceipts = await all(`SELECT DISTINCT observed_at AS observedAt FROM observations
      WHERE connection_id=? AND resource_id GLOB ? AND metric_id='github.daily_net_cost' AND period_start=?`,
      primary,organization+'/*',yesterday+'T00:00:00.000Z');
    assert.deepEqual(skuReceipts,[{observedAt:previousReceipt}]);
    assert.deepEqual(JSON.parse((await details(primary,previous.sourceKey)).details),[
      ['product/actions','Actions','2'],['product/packages','Packages','0.25']
    ]);
    for (let offset=0;offset<6;offset++) {
      const date = '2026-11-'+(25+offset);
      await writeSummary('fixture-original',date,amountRows('2','0.25'));
      await backfill(primary,date,'2026-12-03T14:'+String(6+offset).padStart(2,'0')+':00.000Z');
    }
    await writeSummary('fixture-original','2026-11-01',amountRows('1'));
    await backfill(primary,'2026-11-01','2026-12-03T14:12:00.000Z');
    await writeSummary('fixture-original','2026-11-02',amountRows('2'));
    await backfill(primary,'2026-11-02','2026-12-03T14:13:00.000Z');

    const renamedAt = '2026-12-03T14:15:00.000Z';
    const renamedReceipt = '2026-12-03T14:15:02.300Z';
    await writeSummary('fixture-renamed',day,currentRows);
    await setClock(renamedAt,renamedReceipt);
    await connect('fixture-renamed',302,renamedAt,primary);
    assert.deepEqual(await history(primary),[[organization,exactAmount,renamedReceipt]]);
    assert.deepEqual(await raw(primary),[[organization,exactAmount,renamedReceipt],[organization,exactAmount,initialReceipt]]);
    assert.equal((await charge(primary,day)).payer,payer);
    assert.equal((await report(primary)).state,'unavailable','comparison cutoff precedes the retained receipt');
    await setClock(renamedReceipt);
    const organizationReport = await report(primary);
    assert.equal(organizationReport.state,'ready');
    assert.deepEqual(await report(),organizationReport,'sole verified organization is eligible without a connection ID');
    assert.deepEqual(organizationReport.comparisons.map(({currency,previous,current,delta})=>[currency,previous,current,delta]),
      [['USD','2.25',exactAmount,'7652.071000000000000003']]);
    assert.deepEqual(organizationReport.comparisons[0].services.items.map(({label,previous,current})=>[label,previous,current]),
      [['Actions','2','7655.321000000000000003'],['Packages','0.25','-1']]);
    const drivers = organizationReport.comparisons[0].githubSpendDrivers;
    assert.deepEqual([drivers?.state,drivers?.volumeEffect,drivers?.rateEffect,drivers?.discountEffect,drivers?.residual],
      ['ready','0','7652.321000000000000003','1','-1.25']);
    assert.deepEqual(drivers.items.map(({sku,previousRate,currentRate})=>[sku,previousRate,currentRate]),
      [['actions_linux','3','7655.321000000000000003'],['packages_storage',null,null]]);
    const comparisonTool = await request('/mcp',{method:'POST',headers:{cookie,origin,'content-type':'application/json',
      accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name:'get_cost_changes',arguments:{provider:'github',period:'day',connectionId:primary}}})});
    assert.equal(comparisonTool.status,200);
    assert.deepEqual((await comparisonTool.json()).result.structuredContent.data,organizationReport);
    const comparisonPage = '/costs/changes?provider=github&period=day&connectionId='+primary;
    const comparisonHtml = await browser(comparisonPage);
    assert.ok(comparisonHtml.includes('value="'+primary+'"'));
    assert.match(comparisonHtml,/7,654\.32/);
    assert.match(comparisonHtml,/data-github-spend-drivers="ready"/);
    const beforeAnalysis = await requests();
    const reviewed = await anomaly(primary);
    assert.equal(reviewed.state,'assessed');
    assert.equal(reviewed.sourceRef,'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization');
    const [assessment] = reviewed.series;
    assert.equal(assessment.receiptState,'comparable');
    assert.equal(assessment.observedAt,renamedReceipt);
    assert.deepEqual([assessment.assessment.kind,assessment.assessment.observed,assessment.assessment.expected,assessment.assessment.delta],
      ['spike',exactAmount,'2.25','7652.071000000000000003']);
    assert.deepEqual(assessment.details.products?.findings.map(({id})=>id),['product/actions']);
    assert.deepEqual(await anomaly(),reviewed);
    const anomalyTool = await request('/mcp',{method:'POST',headers:{cookie,origin,'content-type':'application/json',
      accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',
        params:{name:'get_cost_anomalies',arguments:{provider:'github',date:day,connectionId:primary}}})});
    assert.equal(anomalyTool.status,200);
    assert.deepEqual((await anomalyTool.json()).result.structuredContent.data,reviewed);
    const anomalyHtml = await browser('/costs?'+new URLSearchParams({githubAnomaly:'1',githubConnection:primary,githubDate:day}));
    assert.match(anomalyHtml,/data-github-anomaly-reason="thresholds_exceeded"/);
    assert.ok(anomalyHtml.includes('href="'+reviewed.sourceRef+'"'));
    assert.ok(anomalyHtml.includes('value="'+primary+'"'));
    const monthReport = await getJson('/api/v1/cost-changes',{provider:'github',period:'monthToDate',connectionId:primary});
    const monthDelta = monthReport.comparisons[0].delta;
    assert.equal(monthDelta,'7653.571000000000000003');
    const overview = await browser('/');
    assert.match(overview,/data-comparison-provider="github" data-comparison-state="ready"/);
    assert.ok(overview.includes('data-comparison-delta="'+monthDelta+'"'));
    const overviewDetail = await browser('/?breakdown=all');
    const overviewLinks = [...overviewDetail.matchAll(/href="(\/costs\/changes\?[^"]+)"/g)]
      .map(([,path])=>new URL(path.replaceAll('&amp;','&'),origin).searchParams)
      .filter(params=>params.get('provider')==='github');
    assert.ok(overviewLinks.some(params=>params.get('connectionId')===primary && params.get('dimension')==='services'));
    assert.ok(overviewLinks.some(params=>params.get('connectionId')===primary && params.get('dimension')==='projects'));
    assert.deepEqual(await requests(),beforeAnalysis);

    const peerAt = renamedAt;
    await setClock(peerAt,renamedReceipt);
    await writeSummary('fixture-peer',day,amountRows('1007'));
    const peer = await connect('fixture-peer',303,peerAt);
    await setClock(renamedReceipt);
    assert.equal((await charge(peer,day)).payer,payer);
    assert.deepEqual(await history(primary),[],'equal-time disagreement between verified apps');
    assert.deepEqual(await current(primary),[]);
    assert.equal((await report()).state,'ambiguous_scope');
    assert.equal((await report(primary)).state,'unavailable');
    assert.equal((await anomaly()).state,'ambiguous_scope');
    assert.equal((await anomaly(primary)).series[0].receiptState,'conflicting');
    const ambiguousOverview = await browser('/');
    assert.match(ambiguousOverview,/data-comparison-provider="github" data-comparison-state="ambiguous_scope"/);
    assert.equal((await raw(primary)).length,2);
    assert.doesNotMatch(await browser(dashboard),/7,654\.32/);
    assert.doesNotMatch(await browser(billing),/7,654\.32/);
    const mcp = await request('/mcp',{method:'POST',headers:{cookie,origin,'content-type':'application/json',
      accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name:'get_cost_history',arguments:{connectionId:primary,metricId:metric,...observedRange}}})});
    assert.equal(mcp.status,200);
    assert.deepEqual(values((await mcp.json()).result.structuredContent.data),[]);

    const recoveredAt = '2026-12-03T14:25:00.000Z';
    await backfill(primary,day,recoveredAt);
    assert.deepEqual(await history(primary),[[organization,exactAmount,recoveredAt]]);
    const wrongOwnerAt = '2026-12-03T14:26:00.000Z';
    await writeSummary('fixture-peer',day,{reportedLogin:'fixture-unrelated',usageItems:[]});
    await backfill(peer,day,wrongOwnerAt,wrongOwnerAt,'invalid_response');
    const deniedAt = '2026-12-03T14:27:00.000Z';
    await writeSummary('fixture-peer',day,{status:403});
    await backfill(peer,day,deniedAt,deniedAt,'unauthorized');
    assert.deepEqual(await history(primary),[[organization,exactAmount,recoveredAt]]);

    const individualAt = '2026-12-03T14:30:00.000Z';
    await writeSummary('fixture-individual',day,amountRows('16.75'));
    await setClock(individualAt);
    const individualResponse = await post('/connections/new/github?/connect&scope=personal',{
      label:'Fixture individual',githubScope:'personal',username:'fixture-individual',apiKey:'fixture-personal-token'
    });
    assert.equal(individualResponse.status,200);
    const {id:individual} = await first("SELECT id FROM connections WHERE label='Fixture individual'");
    await snapshot(individual,individualAt);
    assert.deepEqual(await history(individual),[['user/123','16.75',individualAt]]);
    await writeSummary('fixture-individual',yesterday,amountRows('1.25'));
    await backfill(individual,yesterday,'2026-12-03T14:31:00.000Z');

    const markerReceipts = () => all(`SELECT source_record_key ->> 3 AS conflict,completeness,observed_at AS observedAt FROM cost_records WHERE connection_id=?
      AND metric_id=? AND reported_cost IS NULL AND charge_period_start=? ORDER BY observed_at`,peer,metric,start);
    const conflict = {conflict:'github/organization-conflict',completeness:'unknown',observedAt:renamedReceipt};
    await writeSummary('fixture-peer',day,[]);
    await backfill(peer,day,'2026-12-03T14:35:00.000Z');
    assert.deepEqual(await history(primary),[]);
    assert.deepEqual(await history(individual),[['user/123','16.75',individualAt]]);
    assert.deepEqual(await markerReceipts(),[conflict,{conflict:null,completeness:'unknown',observedAt:'2026-12-03T14:35:00.000Z'}]);
    const withdrawn = await report(primary);
    assert.equal(withdrawn.state,'unavailable');
    assert.deepEqual(withdrawn.gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
    assert.equal((await anomaly(primary)).series[0].receiptState,'empty');
    const personalReport = await report(individual);
    assert.equal(personalReport.state,'ready');
    assert.deepEqual(personalReport.comparisons.map(({currency,previous,current})=>[currency,previous,current]),[['USD','1.25','16.75']]);
    await writeSummary('fixture-peer',day,[...amountRows('555'),{product:'Codespaces',sku:'storage',unitType:'gb-hours',grossAmount:'3'}]);
    await backfill(peer,day,'2026-12-03T14:40:00.000Z');
    assert.deepEqual(await history(primary),[]);
    assert.deepEqual(await markerReceipts(),[conflict,{conflict:null,completeness:'partial',observedAt:'2026-12-03T14:40:00.000Z'}]);
    assert.equal((await anomaly(primary)).series[0].receiptState,'partial');

    const zeroAt = '2026-12-03T14:45:00.000Z';
    await writeSummary('fixture-renamed',day,amountRows('0'));
    await backfill(primary,day,zeroAt);
    assert.deepEqual(await history(primary),[[organization,'0',zeroAt]]);
    assert.deepEqual(JSON.parse((await details(primary,key)).details),[
      ['product/actions','Actions','0'],['product/packages','Packages','0']
    ]);
    assert.deepEqual((await report(primary)).comparisons.map(({currency,previous,current,delta})=>[currency,previous,current,delta]),
      [['USD','2.25','0','-2.25']]);
    const [restored] = (await anomaly(primary)).series;
    assert.deepEqual([restored.receiptState,restored.assessment.observed],['comparable','0']);
    assert.deepEqual(await all('SELECT id FROM cost_anomaly_incidents'),[]);
    assert.deepEqual(await history(individual),[['user/123','16.75',individualAt]]);

    const future = Date.parse('2027-01-01T00:00:00.000Z');
    const cron = async at => {
      await setClock(at);
      assert.equal((await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)})).outcome,'ok');
    };
    async function refresh(at) {
      await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(Date.parse(at),primary).run();
      await cron(at);
      await snapshot(primary,at);
      await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(future,primary).run();
    }
    await DB.prepare('UPDATE connections SET due_at=?').bind(future).run();
    assert.equal((await post('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:slack,enabled:'on'})).status,200);
    assert.equal((await post('/alerts/rules?/saveAnomaly',{notify:'on'})).status,200);
    await writeSummary('fixture-renamed',day,amountRows('7655.321000000000000003','-1'));
    await refresh('2026-12-03T14:48:00.000Z');
    assert.deepEqual(await all('SELECT pending_day FROM cost_anomaly_progress WHERE pending_token IS NOT NULL'),[]);
    const selection = await post('/alerts/rules?/saveGitHubAnomaly',{
      githubConnection:primary,githubProductField:'1',githubProductEnabled:'1'
    });
    assert.equal(selection.status,200,'a verified App organization is eligible for opt-in');
    assert.match(await browser('/alerts/rules'),/name="githubProductEnabled"[^>]*checked/);
    await backfill(primary,day,'2026-12-03T14:49:00.000Z');
    assert.deepEqual(await all('SELECT pending_day FROM cost_anomaly_progress WHERE pending_token IS NOT NULL'),[]);
    await refresh('2026-12-03T14:50:00.000Z');
    const pending = await first(`SELECT connection_id AS connection,pending_day AS day,pending_billing_account_key AS payer,
      pending_reported_cost AS amount FROM cost_anomaly_progress WHERE pending_token IS NOT NULL AND metric_id=?`,metric);
    assert.deepEqual(pending,{connection:primary,day,payer,amount:exactAmount});
    await cron('2026-12-03T14:55:00.000Z');
    const incidents = () => all(`SELECT id,connection_id AS connection,opened_day AS openedDay,healthy_days AS healthyDays,
      resolved_day AS resolvedDay,recovery_threshold AS threshold FROM cost_anomaly_incidents WHERE metric_id=?`,metric);
    const [opened] = await incidents();
    assert.ok(opened);
    assert.deepEqual({...opened,id:undefined},{id:undefined,connection:primary,openedDay:day,healthyDays:0,resolvedDay:null,threshold:'2.25'});
    const productIncidents = () => all(`SELECT id,connection_id AS connection,billing_account_key AS payer,
      github_product_id AS product,recovery_threshold AS threshold,opening_assessment AS assessment,
      healthy_days AS healthyDays,resolved_day AS resolvedDay FROM cost_anomaly_incidents
      WHERE github_product_id IS NOT NULL`);
    const [productIncident,...otherProducts] = await productIncidents();
    assert.deepEqual(otherProducts,[]);
    assert.deepEqual([productIncident?.connection,productIncident?.payer,productIncident?.product,productIncident?.threshold],
      [primary,payer,'product/actions','2']);
    const productOpening = JSON.parse(productIncident.assessment);
    assert.deepEqual([productOpening.observed,productOpening.expected,productOpening.delta],
      ['7655.321000000000000003','2','7653.321000000000000003']);
    assert.deepEqual(await all('SELECT anomaly_incident_id AS incident FROM notification_outbox WHERE state=\'pending\''),
      [{incident:opened.id}],'the account notification takes precedence over a same-day product notification');
    await cron('2026-12-03T15:00:00.000Z');
    const delivered = await all('SELECT message FROM fixture_deliveries');
    assert.equal(delivered.length,1);
    assert.match(delivered[0].message,/GitHub/);
    assert.match(delivered[0].message,/\(UTC\)/);
    assert.ok(delivered[0].message.includes('USD') && delivered[0].message.replaceAll(',','').includes(exactAmount));
    assert.ok(delivered[0].message.includes(origin+'/costs?incident='+opened.id+'#cost-anomaly-'+opened.id));
    await cron('2026-12-03T15:05:00.000Z');
    assert.equal((await incidents()).length,1);
    assert.deepEqual(await all('SELECT message FROM fixture_deliveries'),delivered);
    assert.equal((await post('/costs?/acknowledgeAnomaly&incident='+opened.id,{id:opened.id})).status,200);
    assert.deepEqual(await first('SELECT acknowledged_at AS at FROM cost_anomaly_incidents WHERE id=?',opened.id),
      {at:'2026-12-03T15:05:00.000Z'});
    for (const [collectionDate,reportedDate,healthyDays] of [['2026-12-04','2026-12-03',1],['2026-12-05','2026-12-04',2]]) {
      await writeSummary('fixture-renamed',reportedDate,amountRows('2'));
      await refresh(collectionDate+'T00:00:00.000Z');
      await cron(collectionDate+'T00:05:00.000Z');
      const [incident] = await incidents();
      assert.equal(incident.healthyDays,healthyDays);
      assert.equal(incident.resolvedDay,healthyDays===2 ? reportedDate : null);
      const [productState] = await productIncidents();
      assert.deepEqual([productState.id,productState.healthyDays,productState.resolvedDay],
        [productIncident.id,healthyDays,healthyDays===2 ? reportedDate : null]);
    }
    const readOriginalForecast=()=>first(`SELECT daily_amount AS daily,observed_days AS days,captured_at AS capturedAt
      FROM utc_forecast_samples WHERE connection_id=? AND forecast_date='2026-12-04' AND currency='USD'`,primary);
    const originalForecast=await readOriginalForecast();
    assert.equal(originalForecast?.days,3,'the regular App collection issued a complete three-day forecast');
    assert.equal(originalForecast?.capturedAt,'2026-12-04T00:00:00.000Z');
    assert.ok(Number(originalForecast.daily)>1000,'the issue-time prediction still includes the December 2 spike');
    await writeSummary('fixture-renamed',day,amountRows('4.25'));
    await backfill(primary,day,'2026-12-05T00:10:00.000Z');
    assert.deepEqual(await readOriginalForecast(),originalForecast);
    const seedMonth = DB.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,
      metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,?,?,'daily','account','complete',?)
      ON CONFLICT(connection_id,source_record_key) DO NOTHING`);
    const originalSummaryRef='https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization';
    await DB.batch([
      ...Array.from({length:30},(_,index)=>{
        const from='2026-11-'+String(index+1).padStart(2,'0')+'T00:00:00.000Z';
        const to=new Date(Date.parse(from)+86_400_000).toISOString();
        return seedMonth.bind(primary,JSON.stringify([metric,organization,'USD',from,to]),originalSummaryRef,payer,
          from,to,index===23 ? '-1' : '2',metric,to);
      }),
      DB.prepare(`INSERT INTO utc_forecast_samples(connection_id,forecast_date,currency,source,billing_account_key,
        captured_at,observed_days,daily_amount,month_end_amount)
        VALUES (?,'2026-11-24','USD','github_organization_metered',?,'2026-11-24T08:00:00.000Z',23,'2','60')`).bind(primary,payer)
    ]);
    const beforeForecast = await requests();
    const forecastResponse = await request('/api/v1/forecast?connectionId='+primary,{headers:{cookie,accept:'application/json'}});
    assert.equal(forecastResponse.status,200);
    const forecast = await forecastResponse.json();
    const projected = forecast.data.find(row=>row.providerId==='github');
    assert.ok(projected,'GitHub organization daily receipts yield a forecast');
    const openapi = JSON.parse(await readFile(new URL('../../../docs/openapi.json',import.meta.url),'utf8'));
    const forecastSchema = openapi.paths['/api/v1/forecast'].get.responses['200'].content['application/json'].schema;
    const checkedForecast = new AjvJsonSchemaValidator().getValidator({...forecastSchema,components:openapi.components})(forecast);
    assert.ok(checkedForecast.valid,checkedForecast.errorMessage);
    assert.deepEqual(projected.forecast,{currency:'USD',amount:'81.375'});
    assert.equal(projected.observedDays,4);
    assert.equal(projected.observedThrough,'2026-12-05');
    assert.equal(projected.fixedCosts,null);
    assert.deepEqual(projected.backtest,{scoredDays:1,meanAbsoluteError:{amount:subtractDecimal(originalForecast.daily,'2'),currency:'USD'}});
    assert.deepEqual(forecast.meta.githubCoverage,{state:'ready',connection:organizationReport.connection,
      expectedThrough:'2026-12-05',unavailableCurrencies:[],lastMonthBacktests:[{
        reportingPeriod:{timeZone:'UTC',periodStart:'2026-11-01',periodEnd:'2026-12-01'},
        forecastDate:'2026-11-24',issuedAt:'2026-11-24T08:00:00.000Z',remainingDays:7,
        forecast:{amount:'60',currency:'USD'},actual:{amount:'57.5',currency:'USD'},absoluteError:{amount:'2.5',currency:'USD'}
      }]});
    assert.ok(!JSON.stringify(forecast).includes(payer));
    const forecastTool = await request('/mcp',{method:'POST',headers:{cookie,origin,'content-type':'application/json',
      accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:5,method:'tools/call',
        params:{name:'get_forecast',arguments:{connectionId:primary}}})});
    assert.equal(forecastTool.status,200);
    const forecastData = (await forecastTool.json()).result.structuredContent.data;
    assert.deepEqual(forecastData.rows,forecast.data);
    assert.deepEqual(forecastData.githubCoverage,forecast.meta.githubCoverage);
    const forecastHtml = await browser('/costs?githubForecastConnection='+primary);
    assert.match(forecastHtml,/data-github-forecast-state="ready"/);
    assert.match(forecastHtml,/data-forecast-amount="81\.375"/);
    assert.ok(forecastHtml.includes('data-utc-month-backtest-provider="github"'));
    assert.ok(forecastHtml.includes('data-utc-month-backtest-actual="57.5"'));
    const scopedNetForecast = await browser('/?'+new URLSearchParams({connection:primary,section:'billing',currency:'USD'}));
    assert.match(scopedNetForecast,/id="overview-scoped-forecast"[^>]*data-overview-forecast-state="ready"/);
    assert.match(scopedNetForecast,/data-overview-forecast-actual="10\.5"/);
    assert.match(scopedNetForecast,/data-overview-forecast-remaining="70\.875"/);
    assert.match(scopedNetForecast,/data-overview-forecast-estimate="81\.375"/);
    assert.match(scopedNetForecast,/data-forecast-backtest-provider="github"/);
    assert.doesNotMatch(scopedNetForecast,/data-overview-forecast-combined=/);
    const invalidForecast = await browser('/costs?githubForecastConnection=invalid&githubForecastConnection='+primary);
    assert.match(invalidForecast,/data-github-forecast-invalid-selection/);
    assert.doesNotMatch(invalidForecast,/data-utc-month-backtest-provider="github"/);
    const forecastOverview = await browser('/');
    assert.match(forecastOverview,/data-github-forecast-state="ambiguous_scope"/);
    assert.ok(forecastOverview.includes('/costs#github-forecast-scope'));
    assert.deepEqual(await requests(),beforeForecast);

    const repositoryPath = '/connections/'+primary+'/github-repositories';
    const repositoryRead = repositoryPath+'?/read';
    const reportRow = {date:day,product:'Actions',sku:'actions_linux',quantity:1,unitType:'minutes',pricePerUnit:1,
      grossAmount:1,discountAmount:0,organizationName:'fixture-renamed'};
    const repositoryRows = [{...reportRow,repositoryName:'fixture-renamed/web',pricePerUnit:5.25,grossAmount:5.25,netAmount:'5.25'},
      {...reportRow,repositoryName:'fixture-renamed/docs',pricePerUnit:0,grossAmount:0,netAmount:'0'},
      {...reportRow,quantity:-1,grossAmount:-1,netAmount:'-1'}];
    const setRepositoryReport = rows => DB.prepare('INSERT OR REPLACE INTO fixture_repository_reports VALUES (?,?,?)')
      .bind('fixture-renamed',day,JSON.stringify({usageItems:rows}).replace(/"netAmount":"(-?\d+(?:\.\d+)?)"/g,'"netAmount":$1')).run();
    await setRepositoryReport(repositoryRows);
    const beforeRepository = await requests();
    await browser(repositoryPath);
    assert.ok((await browser(billing)).includes(repositoryPath));
    assert.ok(!(await browser('/connections/'+individual+'?view=billing')).includes('/github-repositories'));
    assert.deepEqual(await requests(),beforeRepository,'opening either dashboard and the form makes no provider calls');
    assert.equal((await post(repositoryRead,[['date',day],['date',yesterday]])).status,400);
    assert.deepEqual(await requests(),beforeRepository);
    const read = await post(repositoryRead,{date:day});
    assert.equal(read.status,200);
    const reportHtml = await read.text();
    assert.match(reportHtml,/data-github-repository-report="ready"/);
    assert.match(reportHtml,/data-github-repository-amount="5\.25"/);
    assert.match(reportHtml,/data-github-repository-amount="0"/);
    assert.match(reportHtml,/fixture-renamed\/web/);
    assert.match(reportHtml,/fixture-renamed\/docs/);
    const expectedCalls = ['POST /app/installations/302/access_tokens',
      'GET /organizations/fixture-renamed/settings/billing/usage?year=2026&month=12&day=2'];
    assert.deepEqual((await requests()).slice(beforeRepository.length),expectedCalls);
    assert.equal((await post(repositoryRead,{date:day})).status,429);
    assert.deepEqual((await requests()).slice(beforeRepository.length),expectedCalls);
    await setClock('2026-12-05T00:11:01.000Z');
    await setRepositoryReport([{...reportRow,repositoryName:'fixture-renamed/web',pricePerUnit:4.24,grossAmount:4.24,netAmount:'4.24'}]);
    const unreconciled = await post(repositoryRead,{date:day});
    assert.equal(unreconciled.status,409);
    assert.doesNotMatch(await unreconciled.text(),/data-github-repository-report="ready"/);
    assert.deepEqual((await requests()).slice(beforeRepository.length),[...expectedCalls,...expectedCalls]);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
