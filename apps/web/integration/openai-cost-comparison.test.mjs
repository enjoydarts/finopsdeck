import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createTestHarness,unstable_splitSqlQuery} from 'wrangler';
import {getCostChangeWindows} from '../../../packages/pricing/src/cost-changes.ts';
import {ociCostAnalysisRef,openaiOrganizationCostRef} from '../../../packages/providers/src/cost-mapping.ts';
import {formatAlertValue} from '../src/lib/alert-values.ts';
import {digestToken} from '../../../packages/core/src/security.ts';
import {openAIForecastScopeKey} from '../src/lib/server/openai-forecast-samples.ts';

const workspace = fileURLToPath(new URL('..',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const dayMs = 86_400_000;
const connectionId = 'e9000000-0000-4000-8000-000000000007';
const otherId = 'e9000000-0000-4000-8000-000000000008';
const fixtureNow = '2026-12-05T16:00:00.000Z';

function dailyCost(db,id,day,amount,receipt,currency = 'USD',completeness = 'complete') {
  return db.prepare(`INSERT INTO cost_records
    (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,charge_period_start,charge_period_end,
      reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'openai/1','provider_api',?,?,?,?,?,'openai.daily_cost','daily','account',?,?)`)
    .bind(id,currency+':'+day+':'+receipt,openaiOrganizationCostRef,currency,day,new Date(Date.parse(day)+dayMs).toISOString(),amount,completeness,receipt);
}

test('OpenAI daily cost comparisons and month-end forecasts agree across the dashboard, REST and MCP', {timeout:30_000}, async () => {
  const built = join(workspace,'.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built,'utf8'));
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-openai-compare-'));
  const configPath = join(root,'wrangler.json');
  const bundle = join(root,'worker');
  await cp(dirname(built),bundle,{recursive:true});
  const fixture = join(bundle,'fixed-clock.mjs');
  await writeFile(fixture,`
    import worker from ${JSON.stringify('./' + basename(config.main))};
    const ActualDate = Date;
    const offset = ActualDate.parse(${JSON.stringify(fixtureNow)}) - ${Date.now()};
    let requestClock;
    const now = () => requestClock ?? ActualDate.now() + offset;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [now()])); }
      static now() { return now(); }
    };
    globalThis.fetch = async () => { throw new Error('Unexpected upstream fetch in OpenAI ledger integration'); };
    export default {
      ...worker,
      async fetch(request,env,ctx) {
        const time = ActualDate.parse(request.headers.get('x-fixture-time'));
        requestClock = Number.isFinite(time) ? time : undefined;
        try {
          return await worker.fetch(request,env,ctx);
        } finally {
          requestClock = undefined;
        }
      }
    };
  `);
  config.main = fixture;
  const setupToken = token();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    const files = (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const browser = path => request(path,{headers:{cookie,accept:'text/html'}});
    const issued = await request('/settings?/createToken',{method:'POST',
      headers:{origin:base,cookie,'x-sveltekit-action':'true',accept:'application/json'},
      body:new URLSearchParams({label:'Worker integration',days:'7'})});
    assert.equal(issued.status,200);
    const action = await issued.json();
    assert.equal(action.type,'success');
    const values = JSON.parse(action.data);
    const readToken = values[values[0].token];
    assert.match(readToken,/^[A-Za-z0-9_-]{43}$/);
    const bearer = {authorization:'Bearer '+readToken};

    await assertComparisonMaturity(DB,request,{cookie,bearer});

    const midnight = Date.parse(fixtureNow.slice(0,10));
    const observedAt = fixtureNow;
    const periodAsOf = new Date(observedAt);
    const previous = new Date(midnight-3*dayMs).toISOString();
    const current = new Date(midnight-2*dayMs).toISOString();
    const earlierReceipt = new Date(midnight-dayMs).toISOString();
    const exact = '6.250000000000000001';
    const readings = new Map([[previous,'0'],[current,exact]]);
    const month = getCostChangeWindows('monthToDate',periodAsOf,1);
    for (const window of month ? [month.current,month.previous] : []) {
      for (let day = Date.parse(window.start); day < Date.parse(window.end); day += dayMs) {
        const iso = new Date(day).toISOString();
        if (!readings.has(iso)) readings.set(iso,'1');
      }
    }
    const insertConnection = id => DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'openai','Synthetic OpenAI cost coverage','paused',?,0)`).bind(id,observedAt);
    const insertReading = (day,amount,receipt = observedAt,currency = 'USD') => dailyCost(DB,connectionId,day,amount,receipt,currency);
    await DB.batch([insertConnection(connectionId),...Array.from(readings,([day,value])=>insertReading(day,value)),
      insertReading(current,'9921',earlierReceipt,'EUR')]);

    const changes = '/costs/changes?provider=openai&period=day';
    const api = '/api/v1/cost-changes?provider=openai&period=day';
    const scope = '&connectionId='+connectionId;
    if (month) {
      const overview = await (await browser('/')).text();
      assert.match(overview,/data-comparison-provider="openai" data-comparison-state="ready"/);
      assert.match(overview,new RegExp('provider=openai&amp;period=monthToDate&amp;connectionId='+connectionId));
    }
    const staleBookmark = await browser(changes+'&connectionId='+otherId);
    assert.equal(staleBookmark.status,200);
    assert.doesNotMatch(await staleBookmark.text(),/name="connectionId"/);
    await insertConnection(otherId).run();

    const readComparison = async (query = '') => {
      const response = await request(api+query,{headers:bearer});
      assert.equal(response.status,200);
      return (await response.json()).data;
    };
    assert.equal((await request(api)).status,401);
    assert.equal((await readComparison()).state,'ambiguous_scope');
    assert.equal((await readComparison('&connectionId='+otherId)).state,'unavailable');
    assert.equal((await request(api+'&connectionId=unknown',{headers:bearer})).status,400);
    const report = await readComparison(scope);
    assert.deepEqual(report.comparisons.map(({currency,current,previous,delta})=>[currency,current,previous,delta]),
      [['USD',exact,'0',exact]]);
    assert.deepEqual(report.gaps,[{currency:'EUR',currentObservedDays:0,previousObservedDays:0}]);
    const mcp = await request('/mcp',{method:'POST',
      headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_changes',
        arguments:{provider:'openai',period:'day',connectionId:connectionId.toUpperCase()}}})});
    assert.equal(mcp.status,200);
    assert.deepEqual((await mcp.json()).result.structuredContent.data,report);
    const page = await browser(changes+scope);
    assert.equal(page.status,200);
    const html = await page.text();
    assert.match(html,/name="connectionId"/);
    assert.match(html,new RegExp('/dashboards/openai\\?connection='+connectionId));
    assert.ok(html.includes(formatAlertValue('ja',exact,'USD','money')));
    const viewerCookie = await assertArchivedCostComparison(DB,request,browser,{cookie,bearer,base,changes,api,scope,previous,current,observedAt,exact});
    await assertPairedMonthlyArchives(DB,request,browser,{cookie,bearer,base,observedAt,viewerCookie});
    await DB.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').bind(connectionId,current.slice(0,10),observedAt).run();
    assert.deepEqual((await readComparison(scope)).comparisons,[]);

    await DB.prepare('DELETE FROM connections WHERE id IN (?,?)').bind(connectionId,otherId).run();
    await assertMonthEndForecast(DB,request,browser,bearer);
    await assertMatureForecastAccuracy(DB,request,browser,bearer);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});

async function assertComparisonMaturity(db,request,{cookie,bearer}) {
  const beforeCutoff = '2026-12-06T23:59:59.999Z';
  const cutoff = '2026-12-07T00:00:00.000Z';
  const nextReceipt = '2026-12-07T00:00:00.001Z';
  const partialReceipt = '2026-12-07T00:00:00.002Z';
  const restoredAt = '2026-12-07T00:00:00.003Z';
  const exact = '-1.000000000000000005';
  const chargeDay = '2026-12-05T00:00:00.000Z';
  const archiveId = '16d3343f-3901-41af-b9d6-6d8a5641852e';
  const archiveSnapshot = [['2026-12-04','0'],['2026-12-05','99']].map(([day,total])=>({
    day,currency:'EUR',total,groupedTotal:total,savedTotal:total,savedObservedAt:day==='2026-12-04' ? '2026-12-06T00:00:00.000Z' : beforeCutoff,
    groups:[{name:'early-archive-project',amount:total,quantity:null,quantityUnit:null}]
  }));
  const read = (path,at,options={}) => request(path,{...options,headers:{...options.headers,'x-fixture-time':at}});
  const apiPath = '/api/v1/cost-changes?provider=openai&connectionId='+connectionId;
  const api = async (at,period='day') => {
    const response = await read(apiPath+'&period='+period,at,{headers:bearer});
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  const costs = '/costs/changes?provider=openai&connectionId='+connectionId;
  const native = report => report.comparisons.map(({currency,current,previous,delta})=>[currency,current,previous,delta]);
  const eur = (day,amount,observedAt=cutoff) => dailyCost(db,connectionId,day+'T00:00:00.000Z',amount,observedAt,'EUR');
  await db.batch([
    db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'openai','Synthetic maturity boundary','connected','2026-11-01T00:00:00.000Z',0)`).bind(connectionId),
    db.prepare("INSERT INTO credentials (connection_id,encrypted) VALUES (?,'fixture-unused')").bind(connectionId),
    db.prepare(`INSERT INTO openai_cost_breakdown_archives
      (id,connection_id,generation,grouping,from_day,to_day,read_at,matched_count,snapshot)
      VALUES (?,?,0,'project_id','2026-12-04','2026-12-05',?,2,?)`)
      .bind(archiveId,connectionId,beforeCutoff,JSON.stringify(archiveSnapshot)),
    ...Array.from({length:5},(_,index)=>eur('2026-11-0'+(index+1),'1',beforeCutoff)),
    eur('2026-12-01','3',beforeCutoff),eur('2026-12-02','1',beforeCutoff),eur('2026-12-03','2',beforeCutoff),
    eur('2026-12-04','0','2026-12-06T00:00:00.000Z'),eur('2026-12-05','99',beforeCutoff)
  ]);
  const early = await api(beforeCutoff);
  assert.deepEqual(native(early),[['EUR','0','2','-2']],
    'A receipt one millisecond before maturity cannot replace the last comparable UTC day');
  assert.deepEqual(early.windows,{previous:{start:'2026-12-03',end:'2026-12-04'},current:{start:'2026-12-04',end:'2026-12-05'}});
  const stillEarly = await api(cutoff);
  assert.deepEqual(stillEarly.windows,{previous:{start:'2026-12-04',end:'2026-12-05'},current:{start:'2026-12-05',end:'2026-12-06'}});
  assert.deepEqual(native(stillEarly),[]);
  assert.deepEqual(stillEarly.gaps,[{currency:'EUR',currentObservedDays:0,previousObservedDays:1}]);
  const readArchive = async () => {
    const response = await read(apiPath+'&period=day&openAiArchiveId='+archiveId,cutoff,{headers:{cookie}});
    assert.equal(response.status,200);
    return (await response.json()).data.openAiArchive;
  };
  assert.deepEqual(await readArchive(),{state:'unavailable'});
  await db.batch([
    eur('2026-12-05',exact),dailyCost(db,connectionId,chargeDay,'7',nextReceipt),
    dailyCost(db,connectionId,chargeDay,'8',partialReceipt,'JPY','partial')
  ]);
  const matured = await api(cutoff);
  assert.equal(matured.state,'ready');
  assert.deepEqual(native(matured),[['EUR',exact,'0',exact]]);
  assert.deepEqual(matured.gaps,[]);
  assert.deepEqual((await readArchive()).series,[{state:'incomplete',currency:'EUR',missingDates:[],changedDates:['2026-12-05']}]);
  const mcp = await read('/mcp',cutoff,{method:'POST',headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'get_cost_changes',
      arguments:{provider:'openai',period:'day',connectionId}}})});
  assert.equal(mcp.status,200);
  assert.deepEqual((await mcp.json()).result.structuredContent.data,matured);
  assert.deepEqual((await api(cutoff,'week')).windows,{
    previous:{start:'2026-11-22',end:'2026-11-29'},current:{start:'2026-11-29',end:'2026-12-06'}
  });

  const month = await api(cutoff,'monthToDate');
  assert.deepEqual(month.windows,{previous:{start:'2026-11-01',end:'2026-11-06'},current:{start:'2026-12-01',end:'2026-12-06'}});
  const total = '4.999999999999999995';
  const delta = '-0.000000000000000005';
  assert.deepEqual(native(month),[['EUR',total,'5',delta]]);
  const browser = async path => {
    const response = await read(path,cutoff,{headers:{cookie,accept:'text/html'}});
    assert.equal(response.status,200);
    return response.text();
  };
  const global = await browser('/');
  assert.match(global,/data-comparison-provider="openai" data-comparison-state="ready"/);
  assert.ok(global.includes(`data-comparison-currency="EUR" data-comparison-delta="${delta}"`));
  const scoped = await browser('/?provider=openai&currency=EUR&from=2026-12-01&to=2026-12-05&connection='+connectionId);
  assert.match(scoped,/id="overview-scoped-spend" data-overview-spend-state="ready"/);
  assert.ok(scoped.includes(`data-overview-spend-comparison-current="${total}"`));
  assert.ok(scoped.includes(`data-overview-spend-comparison-previous="5"`));
  assert.ok(scoped.includes(`data-overview-spend-comparison-delta="${delta}"`));
  assert.ok((await browser(costs+'&period=day')).includes(formatAlertValue('ja',exact,'EUR','money')));

  const switched = await api(nextReceipt);
  assert.deepEqual(native(switched),[]);
  assert.deepEqual(switched.gaps,[{currency:'EUR',currentObservedDays:0,previousObservedDays:1},
    {currency:'USD',currentObservedDays:1,previousObservedDays:0}]);
  const partial = await api(partialReceipt);
  assert.deepEqual(native(partial),[]);
  assert.ok(partial.gaps.every(({currentObservedDays})=>currentObservedDays===0));
  await eur('2026-12-05','0',restoredAt).run();
  assert.deepEqual(native(await api(restoredAt)),[['EUR','0','0','0']]);
  await db.prepare('DELETE FROM connections WHERE id=?').bind(connectionId).run();
}

async function assertMatureForecastAccuracy(db,request,browser,bearer) {
  const ociId='e9000000-0000-4000-8000-000000000015';
  const openaiId='e9000000-0000-4000-8000-000000000016';
  const fixtures=[
    {id:ociId,provider:'oci',source:'oci_cost_analysis',ref:ociCostAnalysisRef,days:21,
      payer:'e'.repeat(64),scope:'forecastConnection',lagging:'2026-12-02T23:59:59.999Z'},
    {id:openaiId,provider:'openai',source:'openai_organization_cost',ref:openaiOrganizationCostRef,days:22,
      payer:await openAIForecastScopeKey(openaiId,0),scope:'openaiForecastConnection',lagging:'2026-12-01T23:59:59.999Z'}
  ];
  const computedAt='2026-11-24T12:00:00.000Z';
  const observedAt='2026-12-03T09:00:00.000Z';
  const quote=db.prepare(`INSERT INTO utc_forecast_samples (connection_id,forecast_date,currency,source,billing_account_key,
    captured_at,observed_days,daily_amount,month_end_amount,training_observed_at)
    VALUES (?,'2026-11-24','USD',?,?,?,?, '2','60',?)`);
  const receipt=db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account','complete',?)`);
  const monthRows=Array.from({length:30},(_,index)=>{
    const from='2026-11-'+String(index+1).padStart(2,'0')+'T00:00:00.000Z';
    return [from,new Date(Date.parse(from)+dayMs).toISOString(),index===29 ? '-1.125000000000000001' : '2'];
  });
  const read=async id=>{
    const response=await request('/api/v1/forecast?connectionId='+id,{headers:bearer});
    assert.equal(response.status,200);
    return response.json();
  };
  await db.batch(fixtures.flatMap(({id,provider,source,ref,payer,days})=>[
    db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,?,?,'connected','2026-11-01T00:00:00.000Z',0)`).bind(id,provider,'Synthetic '+provider+' accuracy'),
    ...monthRows.map(([from,to,amount])=>receipt.bind(id,
      JSON.stringify([provider+'.daily_cost','account','USD',from,to]),provider+'/1',ref,provider==='oci' ? payer : null,
      from,to,amount,provider+'.daily_cost',observedAt)),
    quote.bind(id,source,payer,computedAt,days,provider==='openai' ? '2026-11-24T11:00:00.000Z' : null)
  ]));
  for (const {id,provider,payer,scope,lagging} of fixtures) {
    const report = await read(id);
    const coverageName = provider+'Coverage';
    assert.deepEqual(report.meta[coverageName].lastMonthBacktests,[{
      reportingPeriod:{timeZone:'UTC',periodStart:'2026-11-01',periodEnd:'2026-12-01'},
      forecastDate:'2026-11-24',issuedAt:computedAt,remainingDays:7,
      forecast:{currency:'USD',amount:'60'},actual:{currency:'USD',amount:'56.874999999999999999'},
      absoluteError:{currency:'USD',amount:'3.125000000000000001'}
    }]);
    assert.deepEqual(report.data,[]);
    assert.ok(!JSON.stringify(report).includes(payer));
    const mcp=await request('/mcp',{method:'POST',
      headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:8,method:'tools/call',params:{name:'get_forecast',arguments:{connectionId:id}}})});
    assert.equal(mcp.status,200);
    assert.deepEqual((await mcp.json()).result.structuredContent.data[coverageName],report.meta[coverageName]);
    const costs=await browser('/costs?'+scope+'='+id);
    const html=await costs.text();
    assert.ok(html.includes('data-utc-month-backtest-provider="'+provider+'"'));
    assert.ok(html.includes('data-utc-month-backtest-actual="56.874999999999999999"'));
    const reviseLast = db.prepare("UPDATE cost_records SET observed_at=? WHERE connection_id=? AND charge_period_start='2026-11-30T00:00:00.000Z'");
    await reviseLast.bind(lagging,id).run();
    assert.equal((await read(id)).meta[coverageName].lastMonthBacktests,undefined,'the latest receipt must be mature');
    await reviseLast.bind(observedAt,id).run();
    assert.equal((await read(id)).meta[coverageName].lastMonthBacktests?.length,1);
  }
  await db.prepare('UPDATE connections SET generation=generation+1 WHERE id=?').bind(openaiId).run();
  assert.equal((await read(openaiId)).meta.openaiCoverage.lastMonthBacktests,undefined);
  assert.equal((await read(ociId)).meta.ociCoverage.lastMonthBacktests?.length,1);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM utc_forecast_samples').first('n'),2);
}

async function assertArchivedCostComparison(db,request,browser,context) {
  const {cookie,bearer,base,changes,api,scope,previous,current,observedAt,exact} = context;
  const archiveId = '16d3343f-3901-41af-b9d6-6d8a5641852c';
  const partialId = '16d3343f-3901-41af-b9d6-6d8a5641852d';
  const archivedName = 'project-distinct-archived-evidence';
  const former = previous.slice(0,10);
  const recent = current.slice(0,10);
  const partition = (day,total,identified,unattributed) => ({
    day,currency:'USD',total,groupedTotal:total,savedTotal:total,savedObservedAt:observedAt,
    groups:[[archivedName,identified],[null,unattributed]].map(([name,amount])=>({name,amount,quantity:null,quantityUnit:null}))
  });
  const rows = [partition(former,'0','1','-1'),partition(recent,exact,'3.250000000000000001','3')];
  const save = (id,snapshot,capturedAt = observedAt) => db.prepare(`INSERT INTO openai_cost_breakdown_archives
    (id,connection_id,generation,grouping,from_day,to_day,read_at,matched_count,snapshot)
    VALUES (?, ?, 0, 'project_id', ?, ?, ?, ?, ?)`)
    .bind(id,connectionId,former,recent,capturedAt,snapshot.length,JSON.stringify(snapshot));
  const viewer = token();
  const viewerId = '8af9cf47-8b9b-415f-98e6-eae9dbf49ae3';
  const viewerCookie = 'finopsdeck_session='+viewer;
  await db.batch([
    db.prepare("UPDATE connections SET status='connected' WHERE id=?").bind(connectionId),
    db.prepare("INSERT INTO credentials (connection_id,encrypted) VALUES (?,'fixture-unused')").bind(connectionId),
    save(archiveId,rows),save(partialId,[rows[1]],new Date(Date.parse(observedAt)+1).toISOString()),
    db.prepare(`INSERT INTO workspace_members (id,role,status,locale,time_zone,display_currency,created_at)
      VALUES (?,'viewer','active','ja','Asia/Tokyo','USD',?)`).bind(viewerId,observedAt),
    db.prepare('INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at) VALUES (?,?,?)')
      .bind(await digestToken(viewer),viewerId,Date.parse(observedAt)+dayMs)
  ]);
  const archiveQuery = '&openAiArchiveId='+archiveId;
  const ownerApi = async (query = archiveQuery) => {
    const response = await request(api+scope+query,{headers:{cookie}});
    assert.equal(response.status,200);
    assert.match(response.headers.get('cache-control'),/no-store/);
    return (await response.json()).data;
  };
  const callMcp = (auth,selected = archiveId) => request('/mcp',{
    method:'POST',headers:{origin:base,...auth,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'get_cost_changes',
      arguments:{provider:'openai',period:'day',connectionId,openAiArchiveId:selected}}})
  });
  const expected = {state:'ready',currency:'USD',previous:'0',current:exact,delta:exact,matched:1,
    groups:[{name:archivedName,previous:'1',current:'3.250000000000000001',delta:'2.250000000000000001'}],
    other:null,residual:'4'};
  const selected = await ownerApi();
  assert.equal(selected.openAiArchive.state,'ready');
  assert.deepEqual(selected.openAiArchive.summary,{id:archiveId,from:former,to:recent,grouping:'project_id',readAt:observedAt,matchedCount:2});
  assert.deepEqual(selected.openAiArchive.series,[expected]);
  const native = await ownerApi('');
  assert.equal(native.openAiArchive,undefined);
  assert.deepEqual(selected.comparisons,native.comparisons);
  const mcp = await callMcp({cookie});
  assert.equal(mcp.status,200);
  assert.deepEqual((await mcp.json()).result.structuredContent.data,selected);
  for (const headers of [bearer,{cookie:viewerCookie}]) {
    const denied = await request(api+scope+archiveQuery,{headers});
    assert.equal(denied.status,403);
    assert.doesNotMatch(await denied.text(),new RegExp(archivedName+'|'+archiveId));
    const deniedTool = await callMcp(headers);
    assert.equal(deniedTool.status,200);
    const tool = await deniedTool.json();
    assert.equal(tool.result.isError,true);
    assert.doesNotMatch(JSON.stringify(tool),new RegExp(archivedName+'|'+archiveId));
  }
  assert.equal((await request(api+archiveQuery,{headers:{cookie}})).status,400);
  assert.equal((await request(api+scope+archiveQuery+archiveQuery,{headers:{cookie}})).status,400);
  const resultPage = await browser(changes+scope+archiveQuery);
  assert.equal(resultPage.status,200);
  const rendered = await resultPage.text();
  assert.match(rendered,/data-openai-archive-comparison="ready"/);
  assert.match(rendered,/data-openai-archive-currency="USD"/);
  assert.ok(rendered.includes(archivedName));
  assert.match(rendered,/name="openAiArchiveId"/);
  assert.equal((await browser(changes+scope+archiveQuery+'&period=week')).status,400);
  assert.equal((await browser('/costs/changes?provider=openai&period=bad'+scope+archiveQuery)).status,400);
  const overviewBookmark = await browser('/costs/changes?provider=openai&period=monthToDate&currency=USD&dimension=projects'+scope+archiveQuery);
  assert.equal(overviewBookmark.status,200);
  const monthMarkup = await overviewBookmark.text();
  assert.match(monthMarkup,/data-openai-archive-comparison="ready"/);
  assert.match(monthMarkup,/data-openai-archive-series="incomplete"/);
  assert.doesNotMatch(monthMarkup,new RegExp(archivedName));
  const viewerBase = await request(changes+scope,{headers:{cookie:viewerCookie}});
  assert.equal(viewerBase.status,200);
  assert.doesNotMatch(await viewerBase.text(),new RegExp('name="openAiArchiveId"|'+archivedName+'|'+archiveId));
  assert.equal((await request(changes+scope+archiveQuery,{headers:{cookie:viewerCookie}})).status,403);

  const missing = await ownerApi('&openAiArchiveId='+partialId);
  assert.deepEqual(missing.openAiArchive.series,[{state:'incomplete',currency:'USD',missingDates:[former],changedDates:[]}]);
  await db.prepare(`UPDATE cost_records SET reported_cost='10.250000000000000001'
    WHERE connection_id=? AND billing_currency='USD' AND charge_period_start=?`).bind(connectionId,current).run();
  const revised = await ownerApi();
  assert.equal(revised.comparisons[0].delta,'10.250000000000000001');
  assert.deepEqual(revised.openAiArchive.series,[{state:'incomplete',currency:'USD',missingDates:[],changedDates:[recent]}]);
  await db.prepare(`UPDATE cost_records SET reported_cost=? WHERE connection_id=? AND billing_currency='USD' AND charge_period_start=?`)
    .bind(exact,connectionId,current).run();
  await db.prepare('UPDATE connections SET generation=generation+1 WHERE id=?').bind(connectionId).run();
  const retired = await ownerApi();
  assert.deepEqual(retired.openAiArchive,{state:'unavailable'});
  assert.deepEqual(retired.comparisons,native.comparisons);
  return viewerCookie;
}

async function assertPairedMonthlyArchives(db,request,browser,{cookie,bearer,base,observedAt,viewerCookie}) {
  const previousArchiveId = '31371786-887a-4c37-b3fc-8e54eef0ff1a';
  const currentArchiveId = '31371786-887a-4c37-b3fc-8e54eef0ff1b';
  const project = 'project-paired-month-cost-evidence';
  const originalApi = '/api/v1/cost-changes?provider=openai&period=month&connectionId='+otherId;
  const currentSelection = '&openAiArchiveId='+currentArchiveId;
  const pairSelection = currentSelection+'&openAiPreviousArchiveId='+previousArchiveId;
  const entries = (start,end,capturedAt,total,allocated,remaining) => {
    const data = [];
    for (let time=Date.parse(start);time<Date.parse(end);time+=dayMs) {
      data.push({day:new Date(time).toISOString().slice(0,10),currency:'USD',total,groupedTotal:total,
        savedTotal:total,savedObservedAt:capturedAt,groups:[
          {name:project,amount:allocated,quantity:null,quantityUnit:null},
          {name:null,amount:remaining,quantity:null,quantityUnit:null}
        ]});
    }
    return data;
  };
  const previousCapture = '2026-11-03T12:00:00.000Z';
  const currentCapture = '2026-12-03T12:00:00.000Z';
  const previous = entries('2026-10-01','2026-11-01',previousCapture,'1.000000000000000001','0.5','0.500000000000000001');
  const current = entries('2026-11-01','2026-12-01',currentCapture,'2','1.5','0.5');
  const save = (id,capturedAt,rows) => db.prepare(`INSERT INTO openai_cost_breakdown_archives
    (id,connection_id,generation,grouping,from_day,to_day,read_at,matched_count,snapshot)
    VALUES (?,?,0,'project_id',?,?,?,?,?)`)
    .bind(id,otherId,rows[0].day,rows.at(-1).day,capturedAt,rows.length,JSON.stringify(rows));
  await db.batch([
    db.prepare("UPDATE connections SET status='connected' WHERE id=?").bind(otherId),
    db.prepare("INSERT INTO credentials (connection_id,encrypted) VALUES (?,'fixture-unused')").bind(otherId),
    ...[...previous,...current].map(row=>dailyCost(db,otherId,row.day+'T00:00:00.000Z',row.total,observedAt)),
    save(previousArchiveId,previousCapture,previous),save(currentArchiveId,currentCapture,current)
  ]);
  const read = async selection => {
    const response = await request(originalApi+selection,{headers:{cookie}});
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  const pair = await read(pairSelection);
  assert.deepEqual(pair.windows,{
    previous:{start:'2026-10-01',end:'2026-11-01'},
    current:{start:'2026-11-01',end:'2026-12-01'}
  });
  assert.equal(pair.openAiArchive.state,'ready');
  assert.equal(pair.openAiArchive.previousSummary.id,previousArchiveId);
  assert.equal(pair.openAiArchive.previousSummary.readAt,previousCapture);
  assert.equal(pair.openAiArchive.summary.id,currentArchiveId);
  assert.equal(pair.openAiArchive.summary.readAt,currentCapture);
  assert.deepEqual(pair.openAiArchive.series,[{state:'ready',currency:'USD',previous:'31.000000000000000031',
    current:'60',delta:'28.999999999999999969',matched:1,groups:[{name:project,previous:'15.5',current:'45',delta:'29.5'}],
    other:null,residual:'-0.500000000000000031'}]);
  assert.deepEqual(pair.comparisons,(await read('')).comparisons);
  const single = await read(currentSelection);
  assert.equal(single.openAiArchive.previousSummary,undefined);
  assert.deepEqual(single.openAiArchive.series,[{state:'incomplete',currency:'USD',
    missingDates:previous.map(({day})=>day),changedDates:[]}]);
  const callMcp = (auth,archives) => request('/mcp',{method:'POST',headers:{origin:base,...auth,'content-type':'application/json',
    accept:'application/json, text/event-stream'},body:JSON.stringify({
      jsonrpc:'2.0',id:8,method:'tools/call',params:{name:'get_cost_changes',arguments:{
        provider:'openai',period:'month',connectionId:otherId,...archives
      }}
    })});
  const pairArguments = {openAiArchiveId:currentArchiveId,openAiPreviousArchiveId:previousArchiveId};
  const mcp = await callMcp({cookie},pairArguments);
  assert.equal(mcp.status,200);
  assert.deepEqual((await mcp.json()).result.structuredContent.data,pair);
  const view = '/costs/changes?provider=openai&period=month&connectionId='+otherId;
  const page = await browser(view+pairSelection);
  assert.equal(page.status,200);
  const html = await page.text();
  assert.match(html,/name="openAiPreviousArchiveId"/);
  assert.match(html,/data-openai-archive-source="previous"/);
  assert.match(html,/data-openai-archive-source="current"/);
  assert.match(html,/data-openai-archive-series="ready"/);
  assert.ok(html.includes(project));
  const blankEarlier = await browser(view+currentSelection+'&openAiPreviousArchiveId=');
  assert.equal(blankEarlier.status,200);
  assert.match(await blankEarlier.text(),/data-openai-archive-series="incomplete"/);
  assert.equal((await browser(view+'&openAiPreviousArchiveId=')).status,400);
  for (const invalid of [
    '&openAiPreviousArchiveId='+previousArchiveId,
    currentSelection+'&openAiPreviousArchiveId='+currentArchiveId.toUpperCase(),
    pairSelection+'&openAiPreviousArchiveId='+previousArchiveId
  ]) {
    assert.equal((await request(originalApi+invalid,{headers:{cookie}})).status,400);
    assert.equal((await browser(view+invalid)).status,400);
  }
  const restricted = new RegExp(project+'|'+previousArchiveId+'|'+currentArchiveId);
  for (const headers of [bearer,{cookie:viewerCookie}]) {
    const denied = await request(originalApi+pairSelection,{headers});
    assert.equal(denied.status,403);
    assert.doesNotMatch(await denied.text(),restricted);
    assert.equal((await request(originalApi+'&openAiPreviousArchiveId='+previousArchiveId,{headers})).status,403);
    const deniedMcp = await callMcp(headers,pairArguments);
    assert.equal(deniedMcp.status,200);
    const tool = await deniedMcp.json();
    assert.equal(tool.result.isError,true);
    assert.doesNotMatch(JSON.stringify(tool),restricted);
  }
  assert.equal((await request(view+pairSelection,{headers:{cookie:viewerCookie}})).status,403);
  const otherConnectionId = '16d3343f-3901-41af-b9d6-6d8a5641852c';
  const crossConnection = await read(currentSelection+'&openAiPreviousArchiveId='+otherConnectionId);
  assert.deepEqual(crossConnection.openAiArchive,{state:'unavailable'});

  await db.prepare("UPDATE openai_cost_breakdown_archives SET grouping='line_item' WHERE id=?").bind(previousArchiveId).run();
  const mixedGrouping = await read(pairSelection);
  assert.deepEqual(mixedGrouping.openAiArchive,{state:'different_grouping'});
  assert.deepEqual(mixedGrouping.comparisons,pair.comparisons);
  const mixedPage = await browser(view+pairSelection);
  assert.equal(mixedPage.status,200);
  const mixedMarkup = await mixedPage.text();
  assert.match(mixedMarkup,/data-openai-archive-comparison="different_grouping"/);
  assert.doesNotMatch(mixedMarkup,new RegExp(project));
  await db.prepare("UPDATE openai_cost_breakdown_archives SET grouping='project_id' WHERE id=?").bind(previousArchiveId).run();

  const revise = (day,amount) => db.prepare(`UPDATE cost_records SET reported_cost=?
    WHERE connection_id=? AND billing_currency='USD' AND charge_period_start=?`).bind(amount,otherId,day+'T00:00:00.000Z');
  await db.batch([revise('2026-11-09','2.1'),revise('2026-11-10','1.9')]);
  const revised = await read(pairSelection);
  assert.deepEqual(revised.comparisons,pair.comparisons);
  assert.deepEqual(revised.openAiArchive.series,[{state:'incomplete',currency:'USD',missingDates:[],changedDates:['2026-11-09','2026-11-10']}]);
}

async function assertMonthEndForecast(db,request,browser,bearer) {
  const primary = 'Synthetic OpenAI forecast organization';
  const secondary = 'Synthetic OpenAI duplicate connection';
  const nativeDaily = '6.250000000000000001';
  const nativeMonth = '193.750000000000000031';
  const method = 'utc_daily_reported_cost_run_rate';
  const day = value => '2026-12-0' + value + 'T00:00:00.000Z';
  const connection = (id,label) => db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'openai',?,'connected',?,?)`).bind(id,label,fixtureNow,Date.parse(fixtureNow)+dayMs);
  const openaiCost = (chargeDay,receipt,amount = nativeDaily) => dailyCost(db,connectionId,day(chargeDay),amount,receipt);
  const readForecast = async (id) => {
    const response = await request('/api/v1/forecast' + (id ? '?connectionId='+encodeURIComponent(id) : ''),{headers:bearer});
    assert.equal(response.status,200);
    return response.json();
  };
  const forecastHtml = async path => {
    const response = await browser(path);
    assert.equal(response.status,200);
    return response.text();
  };
  const assertForecastRow = (html,id,currency,amount) => {
    const tags = html.match(/<[^>]*data-forecast-provider="openai"[^>]*>/g) ?? [];
    assert.equal(tags.length,1);
    assert.ok(tags[0].includes('data-forecast-connection="'+id+'"'));
    assert.ok(tags[0].includes('data-forecast-currency="'+currency+'"'));
    assert.ok(tags[0].includes('data-forecast-method="'+method+'"'));
    assert.ok(tags[0].includes('data-forecast-amount="'+amount+'"'));
  };
  const projection = ({data}) => data.filter(row => row.providerId === 'openai');

  await db.batch([
    connection(connectionId,primary),
    openaiCost(1,day(3)),
    openaiCost(2,day(4)),
    openaiCost(3,'2026-12-04T23:59:59.999Z'),
    openaiCost(4,'2026-12-05T01:00:00.000Z','9919'),
    db.prepare(`INSERT INTO fixed_contracts
      (id,name,billing_mode,connection_id,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
      VALUES ('e9000000-0000-4000-8000-000000000009','Synthetic fixed fee','connection',?,
        'monthly','2026-12-01','2026-12-01','99','USD','included')`).bind(connectionId)
  ]);
  const early = projection(await readForecast(connectionId));
  assert.deepEqual(early.map(row => [row.observedDays,row.forecast]),[[2,null]]);

  const matureCharge = openaiCost(3,day(5));
  await matureCharge.run();
  const report = await readForecast(connectionId);
  assert.equal(report.meta.periodStart,'2026-12-01');
  assert.equal(report.meta.periodEnd,'2027-01-01');
  assert.deepEqual(report.meta.openaiCoverage,{
    state:'ready',connection:{id:connectionId,label:primary},expectedThrough:'2026-12-04',unavailableCurrencies:[]
  });
  assert.deepEqual(projection(report).map(row => [row.connectionId,row.method,row.observedDays,row.observedThrough,row.forecast,row.fixedCosts]),[
    [connectionId,method,3,'2026-12-04',{amount:nativeMonth,currency:'USD'},null]
  ]);
  for (const path of ['/','/costs']) {
    const html = await forecastHtml(path);
    assert.match(html,/data-openai-forecast-state="ready"/);
    assertForecastRow(html,connectionId,'USD',nativeMonth);
  }

  await db.batch([connection(otherId,secondary),...[1,2,3].map(chargeDay =>
    dailyCost(db,otherId,day(chargeDay),'2.5',day(chargeDay+2),'EUR'))]);
  const ambiguous = await readForecast();
  assert.equal(ambiguous.meta.openaiCoverage.state,'ambiguous_scope');
  assert.deepEqual(projection(ambiguous),[]);
  for (const path of ['/','/costs']) {
    const html = await forecastHtml(path);
    assert.match(html,/data-openai-forecast-state="ambiguous_scope"/);
    assert.doesNotMatch(html,/data-forecast-provider="openai"/);
  }
  const scopedPath = '/costs?openaiForecastConnection=';
  const secondaryHtml = await forecastHtml(scopedPath+otherId);
  assert.match(secondaryHtml,/name="openaiForecastConnection"/);
  assertForecastRow(secondaryHtml,otherId,'EUR','77.5');
  const independentlyScoped = await readForecast(otherId);
  assert.deepEqual(projection(independentlyScoped).map(row=>[row.connectionId,row.forecast,row.fixedCosts]),[
    [otherId,{amount:'77.5',currency:'EUR'},null]
  ]);

  const mcp = await request('/mcp',{method:'POST',
    headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',
      params:{name:'get_forecast',arguments:{connectionId}}})});
  assert.equal(mcp.status,200);
  const mcpForecast = (await mcp.json()).result.structuredContent.data;
  assert.deepEqual(mcpForecast.openaiCoverage,report.meta.openaiCoverage);
  assert.deepEqual(mcpForecast.rows,report.data);

  await db.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)')
    .bind(connectionId,'2026-12-03','2026-12-05T00:01:00.000Z').run();
  const omitted = projection(await readForecast(connectionId));
  assert.deepEqual(omitted.map(row => [row.observedDays,row.reason,row.forecast]),[[2,'incomplete_history',null]]);
  const afterOmission = await forecastHtml(scopedPath+connectionId);
  assert.doesNotMatch(afterOmission,/data-forecast-amount="193\.750000000000000031"/);
  assert.deepEqual(projection(await readForecast(otherId)),projection(independentlyScoped));
}
