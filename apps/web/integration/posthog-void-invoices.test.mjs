import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createTestHarness,unstable_splitSqlQuery} from 'wrangler';
import {formatMoney} from '../../../packages/i18n/src/index.ts';
import {accountKey} from '../../../packages/providers/src/cost-mapping.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const organization = '497f6eca-6276-4993-bfeb-53cbbbba6f08';
const otherOrganization = 'e0ed68da-d136-4225-baf1-b9052dd1a3e7';
const primary = {label:'EU invoice reader',organizationUuid:organization,region:'eu',apiKey:'phx_ledger_fixture'};
const observer = {label:'EU invoice observer',organizationUuid:organization,region:'eu',apiKey:'phx_observer_fixture'};
const independentEU = {label:'Independent EU organization',organizationUuid:otherOrganization,region:'eu',apiKey:'phx_eu_fixture'};
const independentUS = {label:'US organization with the same ID',organizationUuid:organization,region:'us',apiKey:'phx_us_fixture'};
const late = {label:'Reconnected EU invoice observer',organizationUuid:organization,region:'eu',apiKey:'phx_late_fixture'};
const exact = '9999999999999999.81';
const invoiceId = 'in_voidable';
const resource = 'invoice/'+invoiceId;
const zeroResource = 'invoice/in_zero';
const metrics = ['posthog.invoice_amount_due','posthog.invoice_amount_paid','posthog.invoice_total'];
const originalValues = ['9.13','0.87',exact];
const periodStart = '2026-10-01T00:00:00.000Z';
const periodEnd = '2026-11-01T00:00:00.000Z';
const writtenAt = '2026-11-30T09:30:00.000Z';
const firstVoidAt = '2026-11-30T09:45:00.000Z';
const historicalWindow = {from:'2026-11-30T00:00:00.000Z',to:'2026-11-30T09:39:59.999Z'};
const token = () => randomBytes(32).toString('base64url');

function fixtureWorker(entry) {
  return `
    import worker from ${JSON.stringify('./'+basename(entry))};
    import {AsyncLocalStorage} from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.fixture.now_ms ?? ActualDate.now(); }
    };
    // Match only the PostHog batch's authority check to the fixture's fixed Worker clock.
    function posthogFixtureDB(binding,now) {
      if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid PostHog fixture clock');
      const wallClock = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
      return new Proxy(binding,{get(target,key) {
        if (key==='prepare') return sql => {
          if (sql.trimStart().startsWith('UPDATE connections SET lease_token = ?') &&
              sql.includes("provider_id = 'posthog'") &&
              sql.includes('lease_until > '+wallClock) && sql.includes('processing_until > '+wallClock)) {
            sql = sql.replaceAll(wallClock,String(now));
          }
          return target.prepare(sql);
        };
        const property = Reflect.get(target,key,target);
        return typeof property==='function' ? property.bind(target) : property;
      }});
    }
    const clocked = name => async (event,env,ctx) => {
      const fixture = await env.DB.prepare('SELECT * FROM fixture_posthog').first();
      const workerEnv = name==='queue' ? {...env,DB:posthogFixtureDB(env.DB,fixture.now_ms)} : env;
      return context.run({db:env.DB,fixture},()=>worker[name](event,workerEnv,ctx));
    };
    export default {...worker,fetch:clocked('fetch'),queue:clocked('queue')};

    const accounts = new Map(${JSON.stringify([
      [primary,exact],[observer,exact],[independentEU,'73.19'],[independentUS,'83.21'],[late,'60.25']
    ].map(([{apiKey,region,organizationUuid},amount])=>['Bearer '+apiKey,{region,organizationUuid,amount}]))});
    const billing_period = {current_period_start:'2026-11-01T00:00:00Z',current_period_end:'2026-12-01T00:00:00Z',interval:'month'};
    const invoice = (id,amount,amount_due,amount_paid) => ({id,status:'open',number:id,currency:'eur',total:amount,amount_due,amount_paid,
      period_start:${JSON.stringify(periodStart)},period_end:${JSON.stringify(periodEnd)},created:'2026-11-02T00:15:00Z'});
    const zero = invoice('in_zero','0','0','0');
    const voided = {id:${JSON.stringify(invoiceId)},status:'void'};
    globalThis.fetch = async (input,init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      const auth = request.headers.get('authorization');
      const account = accounts.get(auth);
      const {db,fixture} = context.getStore();
      const prefix = account && '/api/organizations/'+account.organizationUuid+'/billing/';
      if (!account || url.origin!=='https://'+account.region+'.posthog.com' || !url.pathname.startsWith(prefix) ||
          request.method!=='GET' || request.redirect!=='manual') {
        await db.prepare('INSERT INTO fixture_unexpected_fetches DEFAULT VALUES').run();
        throw new Error('Unexpected outbound request in synthetic PostHog invoice fixture');
      }
      const route = url.pathname.slice(prefix.length);
      const cursor = url.searchParams.get('cursor');
      await db.prepare('INSERT INTO fixture_requests VALUES (?,?,?)').bind(fixture.now_ms,route,cursor).run();
      const phase = auth==='Bearer '+fixture.api_key ? fixture.phase : 'open';
      if (route==='invoices/') {
        if (phase==='throttled') {
          if (cursor==='2') return new Response(null,{status:429,headers:{'Retry-After':'60'}});
          const next = new URL(url);
          next.searchParams.set('cursor','2');
          return Response.json({next:next.href,previous:null,results:[voided]});
        }
        const target = phase==='void' ? voided : phase==='repeated-void'
          ? {...voided,currency:'gbp',period_start:'2026-09-01T00:00:00Z',period_end:'2026-10-01T00:00:00Z'}
          : invoice(voided.id,phase==='stale' ? '62.75' : account.amount,'9.13','0.87');
        return Response.json({next:null,previous:null,results:[target,zero]});
      }
      if (route==='spend/') return Response.json({billing_period,usage_reported_through:'2026-11-28',
        current_total_amount_usd:'42.7',current_total_amount_usd_after_discount:'42.7',products:[]});
      if (route==='usage/') return Response.json({billing_period,usage_reported_through:'2026-11-28',usage_summary:[],products:[]});
      if (['limits/','products/','projects/','spend/timeseries/'].includes(route)) return Response.json({count:0,next:null,previous:null,results:[]});
      await db.prepare('INSERT INTO fixture_unexpected_fetches DEFAULT VALUES').run();
      throw new Error('Unexpected PostHog invoice fixture route');
    };
  `;
}

test('PostHog void receipts withhold the same payer invoice across Worker surfaces', {timeout:60_000},async () => {
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-posthog-void-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const setupToken = token();
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle,'posthog-invoice-fixture.mjs');
  await writeFile(fixture,fixtureWorker(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const origin = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_posthog(now_ms INTEGER,api_key TEXT,phase TEXT)'),
      DB.prepare("INSERT INTO fixture_posthog VALUES (?,?,'open')").bind(Date.parse(writtenAt),primary.apiKey),
      DB.prepare('CREATE TABLE fixture_requests(now_ms INTEGER,route TEXT,cursor TEXT)'),
      DB.prepare('CREATE TABLE fixture_unexpected_fetches(id INTEGER PRIMARY KEY)')
    ]);
    const rows = (sql,...args) => DB.prepare(sql).bind(...args).all().then(({results})=>results);
    const request = (path,options) => server.fetch(origin+path,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'EUR'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const action = (path,fields,headers={}) => request(path,{method:'POST',headers:{cookie,origin,accept:'text/html',...headers},
      body:new URLSearchParams(fields)});
    const issued = await action('/settings?/createToken',{label:'Synthetic PostHog invoice read token',days:'1'},
      {accept:'application/json','x-sveltekit-action':'true'});
    assert.equal(issued.status,200);
    const result = await issued.json();
    assert.equal(result.type,'success');
    const values = JSON.parse(result.data);
    const readToken = values[values[0].token];
    assert.match(readToken,/^[A-Za-z0-9_-]{43}$/);
    const bearer = {authorization:'Bearer '+readToken};
    const browser = async path => {
      const response = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200,path);
      return response.text();
    };
    const setFixture = (account,at,phase) => DB.prepare('UPDATE fixture_posthog SET now_ms=?,api_key=?,phase=?')
      .bind(Date.parse(at),account.apiKey,phase).run();
    const settled = async (account,at,expectedError=null) => {
      const check = DB.prepare(`SELECT id,status,last_error,last_collected_at,collection_sources FROM connections
        WHERE provider_id='posthog' AND label=? AND status<>'pending' AND lease_token IS NULL AND last_attempt_at=?`)
        .bind(account.label,Date.parse(at));
      for (let attempt=0;attempt<150;attempt++) {
        const result = await check.first();
        if (result) {
          assert.deepEqual([result.status,result.last_error,result.last_collected_at],[expectedError ? 'partial' : 'connected',expectedError,at]);
          const sources = JSON.parse(result.collection_sources);
          assert.ok(sources.some(source=>source.id==='current_spend' && source.status==='available'));
          assert.deepEqual(sources.find(source=>source.id==='invoices'),expectedError
            ? {id:'invoices',status:'unavailable',error:expectedError} : {id:'invoices',status:'available'});
          return result.id;
        }
        await delay(50);
      }
      assert.fail('PostHog invoice collection did not settle for '+account.label+' at '+at);
    };
    const connect = async (account,at) => {
      await setFixture(account,at,'open');
      assert.equal((await action('/connections/new/posthog?/connect',account)).status,200);
      return settled(account,at);
    };
    const refresh = async (id,account,at,phase,error) => {
      await setFixture(account,at,phase);
      assert.equal((await action('/connections?/collect',{connectionId:id})).status,200);
      assert.equal(await settled(account,at,error),id);
    };
    const api = async (path,connectionId,params={}) => {
      const response = await request('/api/v1/'+path+'?'+new URLSearchParams({connectionId,...params}),{headers:bearer});
      assert.equal(response.status,200);
      return response;
    };
    const costs = async (id,params) => (await (await api('costs',id,params)).json()).data;
    const exports = async id => (await (await api('exports',id,{...historicalWindow,format:'json'})).json()).data;
    const monetaryValues = (data,id=resource) => data.filter(row=>row.resourceId===id && metrics.includes(row.metricId))
      .sort((a,b)=>a.metricId.localeCompare(b.metricId)).map(({metricId,value,currency})=>[metricId,value,currency]);
    const amounts = values => metrics.map((metric,index)=>[metric,values[index],'EUR']);
    const total = value => [['posthog.invoice_total',value,'EUR']];
    const mcp = async (name,connectionId,params={}) => {
      const response = await request('/mcp',{method:'POST',headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{connectionId,...params}}})});
      assert.equal(response.status,200);
      return (await response.json()).result.structuredContent.data;
    };
    const storedMetrics = id => rows(`SELECT metric_id,value,currency,observed_at FROM metric_current
      WHERE connection_id=? AND resource_id=? ORDER BY metric_id`,id,resource);
    const storedObservations = id => rows(`SELECT metric_id,value,currency,observed_at FROM observations
      WHERE connection_id=? AND resource_id=? ORDER BY metric_id,observed_at`,id,resource);
    const ledger = id => rows(`SELECT billing_currency,billed_cost,observed_at FROM cost_records
      WHERE connection_id=? AND resource_id=? AND metric_id='posthog.invoice_total' ORDER BY observed_at`,id,resource);
    const marker = () => rows('SELECT billing_account_key,invoice_resource_id,first_observed_at FROM posthog_void_invoices');
    const chartPath = (id,resourceId=resource) => '/dashboards/posthog?'+new URLSearchParams({connection:id,resource:resourceId,from:'2026-10-01',to:'2026-11-30'});
    const chart = /<article\b[^>]*data-metric-id="posthog\.invoice_total"/;
    const formatted = formatMoney('en','EUR',exact);

    const a = await connect(primary,writtenAt);
    const b = await connect(observer,'2026-11-30T09:31:00.000Z');
    const eu = await connect(independentEU,'2026-11-30T09:32:00.000Z');
    const us = await connect(independentUS,'2026-11-30T09:33:00.000Z');
    for (const id of [a,b]) {
      assert.deepEqual(monetaryValues(await costs(id)),total(exact));
      assert.deepEqual(monetaryValues(await exports(id)),amounts(originalValues));
    }
    assert.deepEqual(monetaryValues(await costs(a,historicalWindow)),total(exact));
    assert.deepEqual(monetaryValues(await mcp('get_cost_history',a,historicalWindow)),total(exact));
    assert.ok((await browser('/connections/'+a+'?view=billing')).includes(formatted));
    assert.ok(chart.test(await browser(chartPath(a))),'The open invoice has a chart in its billing period');
    const saved = await Promise.all([a,b].map(async id=>[await storedMetrics(id),await storedObservations(id),await ledger(id)]));

    const failedAt = '2026-11-30T09:39:00.000Z';
    await refresh(b,observer,failedAt,'throttled','rate_limited');
    assert.deepEqual(await rows("SELECT cursor FROM fixture_requests WHERE now_ms=? AND route='invoices/' ORDER BY rowid",Date.parse(failedAt)),
      [{cursor:null},{cursor:'2'}]);
    for (const id of [a,b]) assert.deepEqual(monetaryValues(await costs(id)),total(exact));

    await refresh(b,observer,firstVoidAt,'void');
    // Exercise an existing public read first, so an older Worker fails on its stale amount.
    assert.deepEqual(monetaryValues(await costs(a)),[],'A sparse peer void must withhold the previously saved invoice amounts');
    const expectedMarker = [{billing_account_key:await accountKey('posthog','eu/'+organization),
      invoice_resource_id:resource,first_observed_at:firstVoidAt}];
    assert.deepEqual(await marker(),expectedMarker);
    const assertHidden = async id => {
      const current = await costs(id);
      assert.deepEqual(monetaryValues(current),[]);
      assert.deepEqual(monetaryValues(current,zeroResource),total('0'));
      assert.ok(current.some(row=>row.metricId==='posthog.current_period_spend' && row.value==='42.7'));
      assert.deepEqual(monetaryValues(await costs(id,historicalWindow)),[]);
      const exported = await exports(id);
      assert.deepEqual(monetaryValues(exported),[]);
      assert.deepEqual(monetaryValues(exported,zeroResource),amounts(['0','0','0']));
      const csv = await (await api('exports',id,{...historicalWindow,format:'csv'})).text();
      assert.ok(!csv.includes('"'+resource+'"'));
      assert.ok(csv.includes('"'+zeroResource+'","posthog.invoice_total","cost","0"'));
      assert.deepEqual(monetaryValues(await mcp('get_costs',id)),[]);
      assert.deepEqual(monetaryValues(await mcp('get_cost_history',id,historicalWindow)),[]);
      const billing = await browser('/connections/'+id+'?view=billing');
      assert.ok(!billing.includes(formatted));
      assert.match(billing,/invoice\/in_zero/);
      const removedChart = await request(chartPath(id),{headers:{cookie,accept:'text/html'}});
      assert.equal(removedChart.status,404,'The void invoice is no longer selectable in the amount chart');
      assert.ok(!chart.test(await removedChart.text()));
      assert.ok(chart.test(await browser(chartPath(id,zeroResource))),'The real zero invoice still has an amount chart');
    };
    await assertHidden(a);
    await assertHidden(b);
    for (const [id,value] of [[eu,'73.19'],[us,'83.21']]) {
      assert.deepEqual(monetaryValues(await costs(id)),total(value));
      assert.deepEqual(monetaryValues(await exports(id)),amounts(['9.13','0.87',value]));
    }
    await refresh(b,observer,'2026-11-30T09:51:00.000Z','repeated-void');
    await refresh(a,primary,'2026-11-30T09:52:00.000Z','stale');
    assert.deepEqual(await marker(),expectedMarker);
    for (const [index,id] of [a,b].entries()) {
      assert.deepEqual([await storedMetrics(id),await storedObservations(id),await ledger(id)],saved[index]);
    }
    assert.equal((await action('/connections?/disconnect',{connectionId:b})).status,200);
    assert.equal(await DB.prepare('SELECT id FROM connections WHERE id=?').bind(b).first(),null);
    const replacement = await connect(late,'2026-11-30T09:53:00.000Z');
    assert.notEqual(replacement,b);
    assert.deepEqual(await marker(),expectedMarker);
    assert.deepEqual([await storedMetrics(replacement),await storedObservations(replacement),await ledger(replacement)],[[],[],[]]);
    assert.deepEqual(monetaryValues(await costs(replacement)),[]);
    assert.deepEqual(monetaryValues(await costs(replacement),zeroResource),total('0'));
    assert.deepEqual(monetaryValues(await costs(a)),[]);
    assert.equal(await DB.prepare('SELECT count(*) AS n FROM fixture_unexpected_fetches').first('n'),0);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
