import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { loadMoonshotCostForecast } from '../src/lib/server/moonshot-cost-forecast.ts';

const globalBill = 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills';
const mainlandBill = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
const february = {periodStart:'2024-02-01',periodEnd:'2024-03-01',timeZone:'Asia/Shanghai'};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const db = {prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({
    all:()=>({results:sql.prepare(query).all(...args)})
  })})} as unknown as D1Database;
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
  return {connect,receipt,read,[Symbol.dispose]:()=>sql.close()};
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

test('a re-read after a scored day closed withholds retrospective error even if it precedes the final scored day',async()=>{
  using f = fixture();
  f.connect('selected');
  for (const day of ['01','02','03','04','05']) f.receipt('2024-02-'+day,'2');
  const at = '2024-02-05T23:00:00.000Z';
  assert.deepEqual((await f.read(at)).rows[0]?.backtest,{scoredDays:2,meanAbsoluteError:{currency:'USD',amount:'0'}});
  f.receipt('2024-02-01','3',{at:'2024-02-04T16:00:00.000Z'});
  const revised = (await f.read(at)).rows[0];
  assert.deepEqual(revised?.forecast,{currency:'USD',amount:'63.8'});
  assert.equal(revised?.lastObservedAt,at);
  assert.equal(revised?.backtest,null);
  f.receipt('2024-02-01','3',{at:'2024-02-06T10:00:00.000Z'});
  assert.equal((await f.read('2024-02-06T11:00:00.000Z')).rows[0]?.lastObservedAt,'2024-02-06T10:00:00.000Z');
});
