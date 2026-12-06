import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import type { CollectionPage } from '../../../packages/plugin-sdk/src/index.ts';
import { accountKey, mapCostRecords, moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import { moonshotBillingWrites } from '../src/lib/server/moonshot-wallet-receipts.ts';
import { captureMoonshotForecast } from '../src/lib/server/moonshot-forecast-samples.ts';
import { loadMoonshotCostForecast, loadScopedMoonshotCostForecast } from '../src/lib/server/moonshot-cost-forecast.ts';

const globalBill = 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills';
const mainlandBill = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
const february = {periodStart:'2024-02-01',periodEnd:'2024-03-01',timeZone:'Asia/Shanghai'};

function fixture() {
  const plans:string[]=[];
  let beforeWrite:(()=>void)|undefined;
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const db = {prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({
    first:()=>sql.prepare(query).get(...args),all:()=>({results:sql.prepare(query).all(...args)}),
    run:()=>{
      plans.push(sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>row.detail).join('\n'));
      return sql.prepare(query).run(...args);
    }
  })}), batch:(stmts:{run:()=>unknown}[])=>{beforeWrite?.(); return stmts.map(stmt=>stmt.run());}} as unknown as D1Database;
  function connect(id:string) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'moonshot',?,'connected','2024-01-01',0)`).run(id,id);
  }
  function receipt(date:string,amount:string|null,options:{
    id?:string; payer?:string; currency?:'USD'|'CNY'; at?:string
  }={}) {
    const {id='selected',payer='a'.repeat(64),currency='USD'} = options;
    const day = moonshotReportingDay(date);
    const metric = 'moonshot.daily_billed_fee';
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
      metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(id,JSON.stringify([metric,payer,date]),amount===null?'moonshot/empty_daily_bill':'moonshot/1',
        currency==='CNY'?mainlandBill:globalBill,payer,currency,day.periodStart,day.periodEnd,date,amount,metric,
        amount===null?'unknown':'complete',options.at ?? day.readyAt);
  }
  const read = (at:string,id?:string|null)=>loadMoonshotCostForecast(db,new Date(at),id);
  async function issue(date:string,currency:'USD'|'CNY',amount:string,options:{clock?:()=>string;historyDate?:string}={}) {
    const native=moonshotReportingDay(date);
    const billingAccountId=currency==='USD'?'global/org':'china/org';
    const observedAt=native.readyAt;
    const page:CollectionPage={moonshotBillingEvidence:{billingAccountId,currency,reportedDate:date},
      sources:[{id:'moonshot-admin-organization',status:'available'},{id:'moonshot-admin-daily-bills',status:'available'}],
      observations:[{metricId:moonshotDailyCharge,resourceId:'account',kind:'cost',source:'api',quality:'actual',
        coverage:'account',completeness:'complete',unit:'money',value:amount,observedAt,currency,
        reportedDate:date,periodStart:native.periodStart,periodEnd:native.periodEnd,costEvidence:{billingAccountId}}]};
    sql.prepare('UPDATE connections SET last_collected_at=? WHERE id=?').run(observedAt,'selected');
    const records=await mapCostRecords('moonshot','selected',page.observations);
    assert.equal(records.length,1);
    await captureMoonshotForecast(db,{connectionId:'selected',generation:0,observedAt,historyDate:options.historyDate},
      page,records,options.clock ?? (()=>observedAt));
  }
  return {connect,receipt,read,issue,sql,db,plans,beforeWrite:(change?:()=>void)=>{beforeWrite=change;},[Symbol.dispose]:()=>sql.close()};
}

test('Moonshot anchors the reporting month at Shanghai midnight and waits for its first native bill',async()=>{
  using f = fixture();
  f.connect('selected');
  f.receipt('2024-01-30','9');
  f.receipt('2024-02-01','0');
  for (const time of ['2024-01-31T16:00:00.000Z','2024-02-01T22:59:59.999Z']) {
    const report = await f.read(time);
    assert.deepEqual(report,{coverage:{state:'waiting_for_period',connection:{id:'selected',label:'selected'},
      expectedThrough:null,unavailableCurrencies:[],reportingPeriod:february},rows:[]});
  }
  const first = await f.read('2024-02-01T23:00:00.000Z');
  assert.equal(first.coverage.expectedThrough,'2024-02-02');
  assert.equal(first.rows[0]?.reason,'insufficient_days');
  assert.equal(first.rows[0]?.observedDays,1);
  assert.equal(first.rows[0]?.forecast,null);
  const nextYear = await f.read('2024-12-31T16:00:00.000Z','selected');
  assert.deepEqual(nextYear.coverage.reportingPeriod,{periodStart:'2025-01-01',periodEnd:'2025-02-01',timeZone:'Asia/Shanghai'});
  assert.equal(nextYear.coverage.state,'waiting_for_period');
});

test('Moonshot forecasts the leap-month total and range from exact regional usage fees including zero',async()=>{
  using f = fixture();
  f.connect('selected');
  const mainland = {currency:'CNY'} as const;
  f.receipt('2024-01-31','9');
  f.receipt('2024-02-01','92233720368547.75807',mainland);
  f.receipt('2024-02-02','0',mainland);
  f.receipt('2024-02-03','0.00002',mainland);
  const before = await f.read('2024-02-03T22:59:59.999Z');
  assert.equal(before.rows[0]?.observedDays,2);
  assert.equal(before.rows[0]?.forecast,null);
  const report = await f.read('2024-02-03T23:00:00.000Z');
  assert.equal(report.coverage.state,'ready');
  assert.deepEqual(report.rows,[{
    connectionId:'selected',connectionLabel:'selected',providerId:'moonshot',metricId:'moonshot.daily_billed_fee',
    currency:'CNY',sourceRef:mainlandBill,resourceId:'account',coverage:'account',method:'shanghai_daily_reported_cost_run_rate',
    reportingPeriod:february,observedThrough:'2024-02-04',lastObservedAt:'2024-02-03T23:00:00.000Z',
    forecast:{amount:'891592630229294.99487',currency:'CNY'},quality:'forecast',reason:'projected',observedDays:3,
    scenarioRange:{low:{amount:'92233720368547.75809',currency:'CNY'},high:{amount:'2490310449950789.46791',currency:'CNY'}},
    backtest:null
  }]);
});

test('a missing ready bill withholds the projection and a peer can veto a selected receipt but cannot supply it',async()=>{
  using f = fixture();
  f.connect('selected'); f.connect('peer');
  f.receipt('2024-02-01','0');
  f.receipt('2024-02-02','0');
  f.receipt('2024-02-03','0',{id:'peer'});
  const at = '2024-02-03T23:00:00.000Z';
  assert.equal((await f.read(at)).coverage.state,'ambiguous_scope');
  assert.equal((await f.read(at,null)).coverage.state,'no_connection');
  assert.equal((await f.read(at,'unknown')).coverage.state,'no_connection');
  const read = ()=>f.read(at,'selected');
  const gap = await read();
  assert.equal(gap.coverage.expectedThrough,'2024-02-04');
  assert.equal(gap.rows[0]?.observedThrough,'2024-02-03');
  assert.equal(gap.rows[0]?.reason,'incomplete_history');
  assert.equal(gap.rows[0]?.forecast,null);
  f.receipt('2024-02-03','0');
  assert.deepEqual((await read()).rows[0]?.forecast,{currency:'USD',amount:'0'});
  f.receipt('2024-02-02',null,{id:'peer'});
  const withdrawn = (await read()).rows[0];
  assert.equal(withdrawn?.observedDays,2);
  assert.equal(withdrawn?.reason,'incomplete_history');
  assert.equal(withdrawn?.scenarioRange,null);
  assert.equal(withdrawn?.observedThrough,'2024-02-04');
  f.receipt('2024-02-02','0',{at:'2024-02-03T22:00:00.000Z'});
  const restored = (await read()).rows[0];
  assert.deepEqual(restored?.forecast,{currency:'USD',amount:'0'});
  assert.equal(restored?.sourceRef,globalBill);
  f.receipt('2024-02-02',null,{payer:'b'.repeat(64)});
  assert.equal((await read()).coverage.state,'ambiguous_scope');
});

test('Moonshot names the currency of verified empty bills and does not project an inference-only connection',async()=>{
  using f = fixture();
  f.connect('selected');
  const at = '2024-02-03T23:00:00.000Z';
  assert.equal((await f.read(at)).coverage.state,'unavailable');
  f.receipt('2024-02-01',null);
  const empty = await f.read(at);
  assert.deepEqual(empty.coverage.unavailableCurrencies,['USD']);
  assert.deepEqual(empty.rows,[]);
});

test('a first read never scores a forecast that was not issued',async()=>{
  using f = fixture();
  f.connect('selected');
  for (const day of ['01','02','03','04','05']) f.receipt('2024-02-'+day,'2');
  const at = '2024-02-05T23:00:00.000Z';
  assert.equal((await f.read(at)).rows[0]?.backtest,null);
  f.receipt('2024-02-01','3',{at:'2024-02-04T16:00:00.000Z'});
  const revised = (await f.read(at)).rows[0];
  assert.deepEqual(revised?.forecast,{currency:'USD',amount:'63.8'});
  assert.equal(revised?.lastObservedAt,at);
  assert.equal(revised?.backtest,null);
  f.receipt('2024-02-01','3',{at:'2024-02-06T10:00:00.000Z'});
  assert.equal((await f.read('2024-02-06T11:00:00.000Z')).rows[0]?.lastObservedAt,'2024-02-06T10:00:00.000Z');
});

test('a Shanghai 07:00 issuance keeps its prediction through training and actual revisions',async()=>{
  using f=fixture();
  f.connect('selected');
  const payer=await accountKey('moonshot','china/org');
  const scope={payer,currency:'CNY'} as const;
  for (const day of ['01','02','03']) f.receipt('2024-02-'+day,'2',scope);
  await f.issue('2024-02-03','CNY','2',{historyDate:'2024-02-03'});
  const saved=()=>f.sql.prepare('SELECT * FROM issued_forecast_samples').all();
  assert.equal(saved().length,0);
  await f.issue('2024-02-03','CNY','2');
  assert.equal(saved()[0]?.captured_at,'2024-02-03T23:00:00.000Z');
  assert.equal(saved()[0]?.forecast_date,'2024-02-04');
  assert.match(f.plans[0]!,/SEARCH m USING (?:COVERING )?INDEX moonshot_bill_observation \(connection_id=\? AND reported_date>\? AND reported_date<\?\)/);
  assert.match(f.plans[0]!,/SEARCH peer USING INDEX moonshot_bill_peer_revision \(source_record_key=\? AND observed_at>\?\)/);
  f.receipt('2024-02-01','5',{...scope,at:'2024-02-04T00:00:00.000Z'});
  await f.issue('2024-02-03','CNY','2',{clock:()=> '2024-02-04T01:00:00.000Z'});
  assert.equal(saved()[0]?.daily_amount,'2');
  f.receipt('2024-02-04','7',scope);
  const read=()=>f.read('2024-02-05T05:00:00.000Z','selected');
  assert.deepEqual((await read()).rows[0]?.backtest,{scoredDays:1,meanAbsoluteError:{amount:'5',currency:'CNY'}});
  f.receipt('2024-02-04',null,{...scope,at:'2024-02-05T01:00:00.000Z'});
  assert.equal((await read()).rows[0]?.backtest,null);
  f.receipt('2024-02-04','0',{...scope,at:'2024-02-05T03:00:00.000Z'});
  assert.deepEqual((await read()).rows[0]?.backtest,{scoredDays:1,meanAbsoluteError:{amount:'2',currency:'CNY'}});
});

test('capture rechecks every Shanghai bill and peer at insertion plus the open Shanghai day',async()=>{
  using f=fixture();
  f.connect('selected'); f.connect('peer');
  const payer=await accountKey('moonshot','global/org');
  const scope={payer};
  for (const day of ['01','02','03']) f.receipt('2024-02-'+day,'2',scope);
  const race=async(change:()=>void)=>{
    f.sql.exec('SAVEPOINT race');
    f.beforeWrite(change);
    await f.issue('2024-02-03','USD','2');
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM issued_forecast_samples').get()?.n,0);
    f.sql.exec('ROLLBACK TO race; RELEASE race');
    f.beforeWrite();
  };
  await race(()=>f.receipt('2024-02-01','4',scope));
  await race(()=>f.receipt('2024-02-01','2',{...scope,at:'2024-02-02T02:00:00.000Z'}));
  await race(()=>f.receipt('2024-02-01',null,{...scope,id:'peer'}));
  await race(()=>f.receipt('2024-02-01','4',{...scope,id:'peer'}));
  await race(()=>f.receipt('2024-02-01',null,{payer:'b'.repeat(64),currency:'CNY'}));
  await race(()=>f.sql.prepare('INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at) VALUES (?,?,?,?)')
    .run('selected','b'.repeat(64),'USD','2024-02-03T23:00:00.000Z'));
  await race(()=>f.sql.exec("UPDATE connections SET last_collected_at='2024-02-03T23:01:00.000Z' WHERE id='selected'"));
  await race(()=>f.sql.exec("UPDATE connections SET generation=1 WHERE id='selected'"));
  const times=['2024-02-03T23:00:00.000Z','2024-02-04T16:00:00.000Z'];
  await f.issue('2024-02-03','USD','2',{clock:()=>times.shift()!});
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM issued_forecast_samples').get()?.n,0);
});

test('the seven-date checkpoint uses the complete previous Shanghai month after its last bill is published',async()=>{
  using f=fixture();
  f.connect('selected');
  const payer=await accountKey('moonshot','global/org');
  const bill=(day:number,amount:string|null)=>f.receipt('2024-02-'+String(day).padStart(2,'0'),amount,{payer});
  for(let day=1;day<=22;day++) bill(day,'2');
  await f.issue('2024-02-22','USD','2');
  for(let day=23;day<=29;day++) bill(day,'3');
  assert.equal((await f.read('2024-02-29T22:59:59.999Z')).coverage.lastMonthBacktests,undefined);
  const report=await f.read('2024-02-29T23:00:00.000Z');
  assert.equal(report.coverage.state,'waiting_for_period');
  assert.deepEqual(report.coverage.lastMonthBacktests,[{reportingPeriod:february,forecastDate:'2024-02-23',
    remainingDays:7,issuedAt:'2024-02-22T23:00:00.000Z',forecast:{amount:'58',currency:'USD'},
    actual:{amount:'65',currency:'USD'},absoluteError:{amount:'7',currency:'USD'}}]);
  f.sql.prepare(`INSERT INTO moonshot_wallet_receipts
    (connection_id,generation,billing_account_key,currency,observed_at,latest_bill_day) VALUES ('selected',0,?,'CNY',?,?)`)
    .run('b'.repeat(64),'2024-03-01T01:00:00.000Z','2024-02-29');
  assert.equal((await f.read('2024-03-01T01:00:00.000Z')).coverage.lastMonthBacktests,undefined);
  for (const status of ['paused','connected']) {
    f.sql.prepare('UPDATE connections SET generation=generation+1,status=? WHERE id=?').run(status,'selected');
    assert.equal((await f.read('2024-03-01T01:01:00.000Z')).coverage.lastMonthBacktests,undefined);
  }
  f.receipt('2024-02-29','3',{payer,at:'2024-03-01T02:00:00.000Z'});
  assert.deepEqual((await f.read('2024-03-01T02:00:00.000Z')).coverage.lastMonthBacktests,report.coverage.lastMonthBacktests);
  bill(1,null);
  assert.equal((await f.read('2024-03-01T02:00:00.000Z')).coverage.lastMonthBacktests,undefined);
});


test('regular organization identity survives unavailable wallet and bill sources and cannot be replaced by stale or historical reads',async()=>{
  using f=fixture();
  f.connect('selected');
  const payer=await accountKey('moonshot','global/org');
  for(let day=1;day<=29;day++) f.receipt('2024-02-'+String(day).padStart(2,'0'),'2',{payer});
  await f.issue('2024-02-22','USD','2');
  const before=await f.read('2024-02-29T23:00:00.000Z');
  assert.equal(before.coverage.lastMonthBacktests?.length,1);
  f.sql.prepare("UPDATE connections SET lease_token='active' WHERE id='selected'").run();
  const identity=async (org:string,at:string,historyDate?:string)=>{
    const date='2024-02-29';
    const page:CollectionPage={moonshotBillingEvidence:{billingAccountId:'global/'+org,currency:'USD',reportedDate:date},
      sources:[{id:'moonshot-admin-organization',status:'available'},{id:'moonshot-admin-daily-bills',status:'unavailable'},
        {id:'moonshot-admin-account',status:'unavailable'}],observations:[]};
    const job={connectionId:'selected',generation:0,leaseToken:'active',observedAt:at,historyDate};
    for (const stmt of await moonshotBillingWrites(f.db,job,page,[],at,at)) await stmt.run();
  };
  const first='2024-03-01T01:00:00.000Z';
  const last='2024-03-01T02:00:00.000Z';
  await identity('new-org',first);
  assert.equal((await f.read(first)).coverage.lastMonthBacktests,undefined);
  await identity('new-org',last);
  f.sql.prepare('UPDATE connections SET last_collected_at=? WHERE id=?').run(last,'selected');
  const authority=()=>f.sql.prepare('SELECT observed_at FROM moonshot_forecast_payers').get()?.observed_at;
  assert.equal(authority(),first);
  await identity('org','2024-03-01T01:30:00.000Z');
  await identity('org',last,'2024-02-29');
  assert.equal(authority(),first);
  f.receipt('2024-02-29','2',{payer,at:last});
  assert.equal((await f.read(last)).coverage.lastMonthBacktests,undefined);
  const restored='2024-03-01T03:00:00.000Z';
  await identity('org',restored);
  assert.deepEqual((await f.read(restored)).coverage.lastMonthBacktests,before.coverage.lastMonthBacktests);
});

test('scoped Moonshot forecasts withhold old-payer totals and accuracy after a midmonth switch',async()=>{
  using f=fixture();
  f.connect('selected');
  const payer=await accountKey('moonshot','global/org');
  for (let day=1;day<=29;day++) f.receipt('2024-02-'+String(day).padStart(2,'0'),'2',{payer});
  await f.issue('2024-02-22','USD','2');
  for (const [day,amount] of [['01','2'],['02','0'],['03','2'],['04','4']] as const) {
    f.receipt('2024-03-'+day,amount,{payer});
  }
  await f.issue('2024-03-03','USD','2');
  const storeIdentity=f.sql.prepare(`INSERT OR REPLACE INTO moonshot_forecast_payers
    (connection_id,billing_account_key,currency,observed_at) VALUES ('selected',?,'USD',?)`);

  const at='2024-03-04T23:00:00.000Z';
  const read=(time:string)=>loadScopedMoonshotCostForecast(f.db,new Date(time),'selected');
  assert.deepEqual((await read(at)).rows,[]);
  storeIdentity.run(payer,'2024-02-22T23:00:00.000Z');
  const original=await read(at);
  assert.deepEqual(original.rows[0]?.forecast,{amount:'62',currency:'USD'});
  assert.deepEqual(original.rows[0]?.observedSubtotal,{amount:'8',currency:'USD'});
  assert.deepEqual(original.rows[0]?.estimatedRemainder,{amount:'54',currency:'USD'});
  assert.equal(original.rows[0]?.modelObservedThrough,'2024-03-05');
  assert.equal(original.rows[0]?.backtest?.scoredDays,1);
  assert.equal(original.coverage.lastMonthBacktests?.length,1);

  const switched='2024-03-05T01:00:00.000Z';
  storeIdentity.run('b'.repeat(64),switched);
  const stale=await read(switched);
  assert.equal(stale.coverage.state,'unavailable');
  assert.deepEqual(stale.rows,[]);
  assert.equal(stale.coverage.lastMonthBacktests,undefined);
});

test('scoped Moonshot accuracy is available as the prior month closes with a proven current organization',async()=>{
  using f=fixture();
  f.connect('selected');
  const payer=await accountKey('moonshot','china/org');
  for (let day=1;day<=29;day++) {
    f.receipt('2024-02-'+String(day).padStart(2,'0'),'2',{payer,currency:'CNY'});
  }
  await f.issue('2024-02-22','CNY','2');

  const read=(time:string)=>loadScopedMoonshotCostForecast(f.db,new Date(time),'selected');
  const closing='2024-02-29T23:00:00.000Z';
  assert.equal((await read(closing)).coverage.lastMonthBacktests,undefined);
  f.sql.prepare(`INSERT INTO moonshot_wallet_receipts
    (connection_id,generation,billing_account_key,currency,observed_at,latest_bill_day)
    VALUES ('selected',0,?,'CNY','2024-02-22T23:00:00.000Z','2024-02-22')`).run(payer);

  assert.equal((await read('2024-02-29T22:59:59.999Z')).coverage.lastMonthBacktests,undefined);
  const closed=await read(closing);
  assert.equal(closed.coverage.state,'waiting_for_period');
  assert.deepEqual(closed.reportingPeriod,{timeZone:'Asia/Shanghai',periodStart:'2024-03-01',periodEnd:'2024-04-01'});
  assert.deepEqual(closed.rows,[]);
  assert.deepEqual(closed.coverage.lastMonthBacktests,[{reportingPeriod:february,forecastDate:'2024-02-23',
    remainingDays:7,issuedAt:'2024-02-22T23:00:00.000Z',forecast:{amount:'58',currency:'CNY'},
    actual:{amount:'58',currency:'CNY'},absoluteError:{amount:'0',currency:'CNY'}}]);
});
