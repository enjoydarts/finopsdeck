import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import type { QuotaWindow } from '../../../packages/plugin-sdk/src/quota.ts';
import type { CloudflareWorkersAllowanceForecastEvidence } from '../../../packages/plugin-sdk/src/types.ts';
import { cloudflareWorkersAllowanceForecastWrites, loadCloudflareWorkersAllowanceForecastEvidence } from
  '../src/lib/server/cloudflare-workers-allowance-forecast.ts';
import { runCollection } from '../src/lib/server/collector.ts';
import { quotaWindowWrites, retireQuotaWindows } from '../src/lib/server/quota-windows.ts';

const requests = 'cloudflare.workers_standard_metered_requests';
const cpu = 'cloudflare.workers_standard_metered_cpu_ms';
const job = {connectionId:'cloudflare',generation:0,leaseToken:'lease'};
const midnight = (day: string) => day + 'T00:00:00.000Z';
const observed = (time = '10:00', day = '2028-02-12') => day + 'T' + time + ':00.000Z';
const windowStart = '2028-02-08T07:00:00.000Z';
const resetAt = '2028-03-08T07:00:00.000Z';

function quota(override: Partial<QuotaWindow> = {}): QuotaWindow {
  return {connectionId:job.connectionId,scope:'account',scopeId:'account',metricKey:requests,unit:'requests',
    used:'9007199254740993',limit:'10000000000000000',limitKind:'finite',currency:null,kind:'included',windowType:'billing',
    windowCadence:'month',windowStart,windowEnd:resetAt,resetAt,timezone:null,observedAt:observed(),
    sourceRef:'cloudflare.workers-paid.requests',quality:'actual',coverage:'complete',...override};
}

const history = [
  [midnight('2028-02-12'),'9007199254740993'],
  [midnight('2028-02-11'),'9007199254740992'],
  [midnight('2028-02-10'),'9007199254740991'],
  [midnight('2028-02-09'),'0']
] as const;
const evidence: CloudflareWorkersAllowanceForecastEvidence = {metricId:requests,history,usdPrices:true};

const migrations = new URL('../../../packages/db/migrations/',import.meta.url);

function fixture(beforeMigration?: string) {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    if (name === beforeMigration) break;
    sqlite.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const addConnection = (id: string, provider = 'cloudflare') =>
    sqlite.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
      VALUES (?,?,?,'connected','2028-02-08',0,'lease')`).run(id,provider,id + ' account');
  addConnection(job.connectionId);
  function prepare(query: string,args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    const all = ()=>({results:stmt.all(...args)});
    const run = ()=>({meta:stmt.run(...args)});
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),all,run,first:()=>stmt.get(...args) ?? null,
      execute:()=>stmt.columns().length ? all() : run()};
  }
  function transaction<T>(run: ()=>T) {
    sqlite.exec('BEGIN');
    try {
      const result = run();
      sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  }
  const db = {
    prepare,
    batch: (statements: ReturnType<typeof prepare>[])=>transaction(()=>statements.map(stmt=>stmt.execute()))
  } as unknown as D1Database;
  function collect(quotas: readonly QuotaWindow[], snapshots: readonly CloudflareWorkersAllowanceForecastEvidence[] | undefined,
    lease = job) {
    return transaction(()=>{
      for (const statement of quotaWindowWrites(db,lease,quotas)) statement.run();
      const statements = cloudflareWorkersAllowanceForecastWrites(db,lease,quotas,snapshots);
      assert.ok(statements.length <= 1);
      return statements.map(statement=>statement.run().meta.changes);
    });
  }
  const read = (options: Partial<Parameters<typeof loadCloudflareWorkersAllowanceForecastEvidence>[1]> = {}) =>
    loadCloudflareWorkersAllowanceForecastEvidence(db,{now:observed('12:00'),limit:10,...options});
  const close = {[Symbol.dispose]:()=>sqlite.close()};
  return {sqlite,db,collect,read,addConnection,close};
}

test('migration 0126 preserves a stored Workers history and the previous Worker’s indexed quota lookup',async()=>{
  const migration = '0126_cloudflare_d1_kv_allowance_forecasts.sql';
  const f = fixture(migration);
  using _close = f.close;
  f.collect([quota()],undefined);
  f.sqlite.prepare(`INSERT INTO cloudflare_workers_allowance_forecasts
    (connection_id,metric_key,generation,window_start,window_end,observed_at,usage_through,used,quota_limit,history,usd_prices)
    VALUES (?,?,0,?,?,?,?,?,?,?,1)`).run(job.connectionId,requests,windowStart,resetAt,observed(),
      history[0][0],history[0][1],'10000000000000000',JSON.stringify(history));
  const saved = f.sqlite.prepare('SELECT * FROM cloudflare_workers_allowance_forecasts').get();
  f.sqlite.exec(readFileSync(new URL(migration,migrations),'utf8'));
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM cloudflare_workers_allowance_forecasts').get(),saved);
  const legacyLookup = `SELECT q.used FROM quota_windows q INDEXED BY cloudflare_workers_forecast_quota_latest
    WHERE q.connection_id=? AND q.metric_key=? AND q.unit='requests'
      AND q.scope='account' AND q.scope_id='account' AND q.kind='included' AND q.currency=''
      AND q.window_type='billing' AND q.window_cadence='month' AND q.origin='provider'
      AND q.metric_key IN ('cloudflare.workers_standard_metered_cpu_ms','cloudflare.workers_standard_metered_requests')
    ORDER BY q.observed_at DESC,q.window_id DESC LIMIT 1`;
  const args = [job.connectionId,requests];
  assert.equal(f.sqlite.prepare(legacyLookup).get(...args)?.used,history[0][1]);
  const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + legacyLookup).all(...args);
  assert.ok(plan.some(row=>String(row.detail).includes('SEARCH q USING INDEX cloudflare_workers_forecast_quota_latest')));
  assert.deepEqual((await f.read()).map(row=>[row.metricId,JSON.parse(row.history),row.usdPrices]),[[requests,history,1]]);
});

test('matches current Workers allowances and preserves two bounded histories with exact numbers and explicit zero',async()=>{
  const f = fixture();
  using _close = f.close;
  const cpuHistory = [[midnight('2028-02-12'),'1.00000000000000001'],[midnight('2028-02-11'),'0']] as const;
  const cpuQuota = quota({metricKey:cpu,unit:'ms',sourceRef:'cloudflare.workers-paid.cpu_ms',used:cpuHistory[0][1]});
  assert.deepEqual(f.collect([quota(),cpuQuota],[evidence,{metricId:cpu,history:cpuHistory,usdPrices:false}]),[2]);
  const rows = await f.read();
  assert.deepEqual(rows.map(row=>[row.metricId,row.used,JSON.parse(row.history),row.usdPrices]),[
    [cpu,cpuHistory[0][1],cpuHistory,0],[requests,history[0][1],history,1]
  ]);
  assert.deepEqual(rows.map(row=>[row.connectionLabel,row.scopeId,row.windowStart,row.resetAt]),[
    ['cloudflare account','account',windowStart,resetAt],['cloudflare account','account',windowStart,resetAt]
  ]);
  assert.deepEqual(f.collect([quota({observedAt:observed('10:10')})],[evidence]),[0]);
  assert.deepEqual((await f.read()).find(row=>row.metricId===requests)?.history,JSON.stringify(history));
  assert.deepEqual(f.collect([quota({observedAt:observed('10:20')})],[{...evidence,history:history.slice(0,2)}]),[1]);
  assert.equal((await f.read()).find(row=>row.metricId===requests)?.history,JSON.stringify(history.slice(0,2)));
  assert.deepEqual(f.collect([quota({observedAt:observed('10:15')})],[evidence]),[0]);
  assert.equal((await f.read()).find(row=>row.metricId===requests)?.history,JSON.stringify(history.slice(0,2)));
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM cloudflare_workers_allowance_forecasts').get()?.count,2);
});

test('scoped Cloudflare allowance evidence filters before the cap and never falls back to a previous cycle', async () => {
  const f = fixture();
  using _close = f.close;
  f.collect([quota(),quota({metricKey:cpu,unit:'ms',sourceRef:'cloudflare.workers-paid.cpu_ms'})],undefined);
  const scope = {connectionId:job.connectionId,limit:1,sectionMetrics:{ids:[requests],other:false},
    observedFrom:observed(),observedTo:observed('10:30')};
  assert.deepEqual((await f.read(scope)).map(row=>[row.metricId,row.observedAt]),[[requests,observed()]]);

  const nextReset = '2028-03-10T07:00:00.000Z';
  f.collect([quota({windowStart:'2028-02-10T07:00:00.000Z',windowEnd:nextReset,resetAt:nextReset,
    observedAt:observed('10:45')})],undefined);
  assert.deepEqual(await f.read(scope),[]);
  assert.deepEqual((await f.read({...scope,observedTo:observed('10:46')})).map(row=>row.resetAt),[nextReset]);
});

test('keeps existing native usage visible and rejects unrelated or malformed forecast evidence',async()=>{
  const f = fixture();
  using _close = f.close;
  assert.deepEqual(f.collect([quota()],undefined),[]);
  assert.deepEqual((await f.read()).map(row=>[row.used,row.history,row.usdPrices]),[[history[0][1],'[]',0]]);
  const badEvidence: CloudflareWorkersAllowanceForecastEvidence[] = [
    {...evidence,metricId:cpu},
    {...evidence,history:[{}] as unknown as CloudflareWorkersAllowanceForecastEvidence['history']},
    {...evidence,history:[[midnight('2028-02-12'),'9007199254740992']]},
    {...evidence,history:[[midnight('2028-02-10'),history[0][1]]]},
    {...evidence,history:[history[0],history[0]]},
    {...evidence,history:[history[0],[midnight('2028-02-10'),'9007199254740994']]},
    {...evidence,history:[history[0],[midnight('2028-02-08'),'0']]},
    {...evidence,history:[history[0],[midnight('2028-02-10'),'0.1']]},
    {...evidence,history:[history[0],[midnight('2028-02-10'),'010']]},
    {...evidence,history:Array.from({length:9},()=>history[0])}
  ];
  for (const snapshot of badEvidence) {
    assert.deepEqual(f.collect([quota({observedAt:observed('10:10')})],[snapshot]),[]);
  }
  assert.deepEqual(f.collect([quota({observedAt:observed('10:20'),sourceRef:'cloudflare.analytics'})],[evidence]),[]);
  assert.deepEqual(await f.read(),[]);
});

test('D1 histories require the published allowance, integral rows and the current source and reset',async()=>{
  const f = fixture();
  using _close = f.close;
  const metricId = 'cloudflare.d1_metered_rows_read';
  const d1Quota = quota({metricKey:metricId,unit:'rows',sourceRef:'cloudflare.workers-paid.d1.rows_read',limit:'25000000000'});
  const receipt = {...evidence,metricId,usdPrices:false} as const;
  assert.deepEqual(f.collect([d1Quota],[receipt]),[1]);
  assert.deepEqual((await f.read()).map(row=>[row.metricId,row.unit,JSON.parse(row.history),row.usdPrices]),[
    [metricId,'rows',history,0]
  ]);
  assert.deepEqual(f.collect([d1Quota],[{...receipt,history:[history[0],[midnight('2028-02-10'),'1.5']]}]),[]);
  const newer = {...d1Quota,observedAt:observed('10:10'),windowEnd:'2028-03-09T07:00:00.000Z',
    resetAt:'2028-03-09T07:00:00.000Z'};
  f.collect([newer],undefined);
  assert.deepEqual(f.collect([d1Quota],[receipt]),[0]);
  assert.deepEqual((await f.read()).map(row=>[row.resetAt,row.history,row.usdPrices]),[[newer.resetAt,'[]',0]]);
  f.collect([{...newer,observedAt:observed('10:20'),limit:'25000000001'}],[receipt]);
  assert.deepEqual(await f.read(),[]);
  f.collect([{...newer,observedAt:observed('10:30'),sourceRef:'cloudflare.analytics'}],[receipt]);
  assert.deepEqual(await f.read(),[]);
});

test('checks the current quota after an unmatched update, a limit-only read and a subscription withdrawal',async()=>{
  const f = fixture();
  using _close = f.close;
  f.collect([quota()],[evidence]);
  f.collect([quota({observedAt:observed('10:10'),limit:'10000000000000001'})],undefined);
  assert.deepEqual((await f.read()).map(row=>[row.history,row.usdPrices]),[['[]',0]]);
  f.collect([quota({observedAt:observed('10:20'),used:'9007199254740994'})],undefined);
  assert.deepEqual((await f.read()).map(row=>[row.used,row.history]),[['9007199254740994','[]']]);
  f.collect([quota({observedAt:observed('10:30'),used:null})],[evidence]);
  assert.deepEqual(await f.read(),[]);
  f.collect([quota({observedAt:observed('10:40')})],[evidence]);
  assert.equal((await f.read())[0]?.history,JSON.stringify(history));
  for (const statement of retireQuotaWindows(f.db,{...job,observedAt:observed('10:50')},[requests],{cloudflareWorkersPaid:true})) {
    statement.run();
  }
  assert.deepEqual(await f.read(),[]);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM cloudflare_workers_allowance_forecasts').get()?.count,1);
});

test('requires the current generation and lease, and does not reuse evidence across a UTC day or a billing rollover',async()=>{
  const f = fixture();
  using _close = f.close;
  f.collect([quota()],[evidence]);
  f.sqlite.exec("UPDATE connections SET generation=1,lease_token='new' WHERE id='cloudflare'");
  assert.deepEqual(await f.read(),[]);
  assert.deepEqual(f.collect([quota({observedAt:observed('10:10')})],[evidence]),[0]);
  assert.deepEqual(f.collect([quota({observedAt:observed('10:10')})],[evidence],{...job,generation:1}),[0]);
  const currentLease = {...job,generation:1,leaseToken:'new'};
  assert.deepEqual(f.collect([quota({observedAt:observed('10:10')})],[evidence],currentLease),[1]);
  assert.equal((await f.read())[0]?.history,JSON.stringify(history));
  const nextDay = '2028-02-13';
  f.collect([quota({observedAt:observed('10:10',nextDay)})],undefined,currentLease);
  assert.deepEqual((await f.read({now:observed('12:00',nextDay)})).map(row=>row.history),['[]']);
  assert.deepEqual(await f.read({now:resetAt}),[]);
  const rollover = quota({windowStart:resetAt,windowEnd:'2028-04-08T07:00:00.000Z',
    resetAt:'2028-04-08T07:00:00.000Z',observedAt:observed('10:10','2028-03-08'),used:'0'});
  f.collect([rollover],[{...evidence,history:[[midnight('2028-03-08'),'0']]}],currentLease);
  assert.deepEqual((await f.read({now:observed('12:00','2028-03-08')})).map(row=>[row.used,row.history]),[['0','[]']]);
  const newHistory = [[midnight('2028-03-09'),'0']] as const;
  assert.deepEqual(f.collect([{...rollover,observedAt:observed('10:10','2028-03-09')}],
    [{...evidence,history:newHistory}],currentLease),[1]);
  assert.deepEqual((await f.read({now:observed('12:00','2028-03-09')})).map(row=>[row.used,JSON.parse(row.history)]),
    [['0',newHistory]]);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM cloudflare_workers_allowance_forecasts').get()?.count,1);
});

test('bounds the native quota read by connection and preview scope',async()=>{
  const f = fixture();
  using _close = f.close;
  for (const [id,provider] of [['aaa','cloudflare'],['zzz','cloudflare'],['other','resend']]) {
    f.addConnection(id!,provider);
    f.collect([quota({connectionId:id})],[evidence],{...job,connectionId:id!});
  }
  f.collect([quota()],[evidence]);
  assert.deepEqual((await f.read({limit:1})).map(row=>row.connectionId),['aaa']);
  assert.deepEqual((await f.read({previewIds:['zzz','other']})).map(row=>row.connectionId),['zzz']);
  assert.deepEqual((await f.read({connectionId:'cloudflare',previewIds:['zzz']})),[]);
  f.sqlite.exec("UPDATE connections SET status='paused' WHERE id='cloudflare'");
  assert.deepEqual(await f.read({connectionId:'cloudflare'}),[]);
});

test('a new UTC receipt can verify the preceding midnight without borrowing an older receipt',async()=>{
  const f = fixture();
  using _close = f.close;
  const next = (time: string) => observed(time,'2028-02-13');
  f.collect([quota({observedAt:observed('23:55')})],[evidence]);
  f.collect([quota({observedAt:next('00:01')})],undefined);
  assert.deepEqual((await f.read({now:next('00:02')})).map(row=>row.history),['[]']);
  assert.deepEqual(f.collect([quota({observedAt:next('00:03')})],[evidence]),[1]);
  assert.deepEqual((await f.read({now:next('00:04')})).map(row=>[row.observedAt,JSON.parse(row.history)]),[
    [next('00:03'),history]
  ]);
  assert.deepEqual(f.collect([quota({observedAt:next('00:05')})],[evidence]),[0]);
});

test('an exact UTC cycle anchor can only be the zero baseline before a closed usage checkpoint',async()=>{
  const f = fixture();
  using _close = f.close;
  const start = midnight('2028-02-08');
  assert.deepEqual(f.collect([quota({windowStart:start,observedAt:observed('07:00','2028-02-08'),used:'0'})],
    [{...evidence,history:[[start,'0']]}]),[]);
  assert.deepEqual(f.collect([quota({windowStart:start})],
    [{...evidence,history:[history[0],[start,'1']]}]),[]);
  assert.deepEqual(f.collect([quota({windowStart:start,observedAt:observed('10:10')})],
    [{...evidence,history:[history[0],[start,'0']]}]),[1]);
  assert.deepEqual((await f.read()).map(row=>JSON.parse(row.history)),[[history[0],[start,'0']]]);
});

test('the Cloudflare Queue batch uses the subscription receipt crossing UTC midnight and cleans up a delayed cancellation',async t=>{
  const f = fixture();
  using _close = f.close;
  const account = 'a1234567890bcdefa1234567890bcdef';
  const subscription = 'WORKERSFIXTURE1234';
  const secret = createToken();
  f.sqlite.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
    .run(job.connectionId,await encryptCredentials(secret,job.connectionId,{accountId:account,apiKey:'fixture-cloudflare'}));
  let checkedAt = observed('00:01','2028-02-13');
  t.mock.method(Date,'now',()=>Date.parse(checkedAt));
  const dates = [windowStart,...history.map(([through])=>through).reverse()];
  const charges = dates.slice(1).map((ChargePeriodEnd,index)=>({
    BillingAccountId:account,ChargeCategory:'Usage',BillingCurrency:'USD',BillingPeriodStart:windowStart,
    ChargePeriodStart:dates[index],ChargePeriodEnd,ServiceName:'Workers Standard requests',ConsumedUnit:'requests',
    ConsumedQuantity:1_000_000,SubscriptionId:subscription,BilledCost:0,ContractedCost:0
  }));
  const kvCharges = charges.map(row=>({...row,ServiceName:'worker_kv_lists',ConsumedQuantity:0}));
  let state = 'Paid';
  const accountPath = '/client/v4/accounts/' + account;
  const subscriptionPath = accountPath + '/subscriptions/' + subscription;
  const requests: string[] = [];
  const expectedRequests = [
    'GET ' + accountPath + '/billable-usage',
    'GET ' + accountPath + '/d1/database',
    'GET ' + accountPath + '/r2/metrics',
    'GET ' + subscriptionPath,
    'POST /client/v4/graphql AccountUsage',
    'POST /client/v4/graphql R2Bandwidth'
  ];
  t.mock.method(globalThis,'fetch',async (input: RequestInfo | URL, init?: RequestInit)=>{
    const url = new URL(String(input));
    assert.equal(url.origin,'https://api.cloudflare.com');
    if (url.pathname === '/client/v4/graphql') {
      const {operationName} = JSON.parse(String(init?.body));
      requests.push(init?.method + ' ' + url.pathname + ' ' + operationName);
      const data = {viewer:{accounts:[operationName === 'R2Bandwidth'
        ? {accountTag:account,bandwidth:[]} : {accountTag:account}]}};
      return Response.json({data});
    }
    requests.push(init?.method + ' ' + url.pathname);
    if (url.pathname === accountPath + '/d1/database') {
      return Response.json({success:true,errors:[],result:[],result_info:{page:1,per_page:100,total_count:0}});
    }
    if (url.pathname === accountPath + '/r2/metrics') return Response.json({success:true,errors:[],messages:[],result:{}});
    if (url.pathname === accountPath + '/billable-usage') return Response.json({success:true,errors:[],result:[...charges,...kvCharges]});
    assert.equal(url.pathname,subscriptionPath);
    return Response.json({success:true,errors:[],result:{id:subscription,state,frequency:'monthly',
      rate_plan:{id:'WORKERS_PAID',scope:'account',is_contract:false,externally_managed:false},
      current_period_start:windowStart,current_period_end:resetAt}});
  });
  async function snapshot(leaseToken: string, observedAt: string) {
    f.sqlite.prepare('UPDATE connections SET lease_token=?,lease_until=?,processing_until=NULL WHERE id=?')
      .run(leaseToken,Date.now()+60_000,job.connectionId);
    await runCollection({DB:f.db,DATA_ENCRYPTION_KEY_V1:secret} as Env,{...job,leaseToken,observedAt},()=>checkedAt);
    assert.deepEqual(requests.splice(0).sort(),expectedRequests);
  }
  const firstEnqueuedAt = observed('23:55');
  await snapshot('first',firstEnqueuedAt);
  assert.deepEqual((await f.read({now:checkedAt})).map(row=>[row.metricId,row.used,row.limit,row.observedAt,JSON.parse(row.history)]),[
    ['cloudflare.kv_metered_list_requests','0','1000000',checkedAt,[
      [midnight('2028-02-12'),'0'],[midnight('2028-02-11'),'0'],
      [midnight('2028-02-10'),'0'],[midnight('2028-02-09'),'0']
    ]],
    ['cloudflare.workers_standard_metered_requests','4000000','10000000',checkedAt,[
      [midnight('2028-02-12'),'4000000'],[midnight('2028-02-11'),'3000000'],
      [midnight('2028-02-10'),'2000000'],[midnight('2028-02-09'),'1000000']
    ]]
  ]);
  const limitMetric = 'cloudflare.workers_standard_included_requests';
  const currentLimit = f.sqlite.prepare('SELECT observed_at FROM metric_current WHERE metric_id=?');
  assert.equal(currentLimit.get(limitMetric)?.observed_at,checkedAt);
  const currentCost = f.sqlite.prepare("SELECT DISTINCT observed_at FROM metric_current WHERE kind='cost'");
  assert.deepEqual(currentCost.all().map(row=>row.observed_at),[firstEnqueuedAt]);
  state = 'Cancelled';
  const enqueuedAt = checkedAt;
  checkedAt = observed('00:10','2028-02-13');
  await snapshot('cancelled',enqueuedAt);
  assert.deepEqual(await f.read({now:checkedAt}),[]);
  assert.equal(currentLimit.get(limitMetric),undefined);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM quota_windows').get()?.count,0);
});
