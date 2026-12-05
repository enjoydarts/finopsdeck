import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { openRouterActivityWrites } from '../src/lib/server/openrouter-activity-evidence.ts';
import { loadOpenRouterCostForecast } from '../src/lib/server/openrouter-cost-forecast.ts';
import { captureOpenRouterForecast } from '../src/lib/server/openrouter-forecast-samples.ts';

const activity = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint';
const metric = 'openrouter.daily_inference_cost';
const money = (amount:string) => ({amount,currency:'USD'});

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  let queries = 0;
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {
      bind:(...values:SQLInputValue[])=>prepare(query,values),
      first:async()=>sql.prepare(query).get(...args) ?? null,
      all:async()=>{
        queries++;
        return {results:sql.prepare(query).all(...args)};
      },
      run:async()=>sql.prepare(query).run(...args)
    };
  }
  let beforeCapture: (()=>void)|undefined;
  const db = {prepare,batch:async (writes:D1PreparedStatement[])=>{
    beforeCapture?.();
    for (const write of writes) await write.run();
  }} as unknown as D1Database;
  function connect(id:string,provider='openrouter') {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,?,?,'paused','2024-01-01',0)`).run(id,provider,id);
  }
  function receipt(date:string,amount:string,id='one',at?:string) {
    const start = date+'T00:00:00.000Z';
    const end = new Date(Date.parse(start)+86_400_000).toISOString();
    const observedAt = at ?? end;
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metric,'account','USD',start,end]),activity,start,end,amount,metric,observedAt);
    sql.prepare(`INSERT OR REPLACE INTO openrouter_activity_receipts(connection_id,charge_date,observed_at,credit_amount)
      VALUES (?,?,?,?)`).run(id,date,observedAt,amount);
  }
  function read(at:string,id?:string|null) {
    const now = new Date(at);
    const start = now.toISOString().slice(0,7)+'-01';
    const end = new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,1)).toISOString().slice(0,10);
    return loadOpenRouterCostForecast(db,now,start,end,id);
  }
  async function collect(date:string,amount:string|null,at:string,
    {history=false,clock=()=>at,connectionId='one'}:{history?:boolean;clock?:()=>string;connectionId?:string} = {}) {
    const leaseToken='test-lease';
    sql.prepare("UPDATE connections SET status='connected',lease_token=? WHERE id=?").run(leaseToken,connectionId);
    const {generation}=sql.prepare('SELECT generation FROM connections WHERE id=?').get(connectionId)!;
    const job={connectionId,leaseToken,generation:Number(generation),observedAt:at,historyDate:history ? date : undefined};
    if (history) sql.prepare(`INSERT OR REPLACE INTO connection_backfills(connection_id,next_date,end_date,status)
      VALUES (?,?,?,'pending')`).run(connectionId,date,date);
    const periodStart=date+'T00:00:00.000Z';
    const periodEnd=new Date(Date.parse(periodStart)+86_400_000).toISOString();
    const page:CollectionPage={openRouterActivityDate:date,
      sources:[{id:'credits',status:'available'},{id:'activity',status:amount===null ? 'no_data' : 'available'}],
      observations:amount===null ? [] : [{kind:'cost',metricId:metric,resourceId:'account',currency:'USD',unit:'money',
        value:amount,source:'api',quality:'actual',completeness:'complete',coverage:'account',observedAt:at,periodStart,periodEnd}]
    };
    const records=await mapCostRecords('openrouter',connectionId,page.observations);
    for (const statement of [...costRecordWrites(db,job,records),...openRouterActivityWrites(db,job,page,records)]) await statement.run();
    if (!history) sql.prepare('UPDATE connections SET last_collected_at=?,lease_token=NULL WHERE id=?').run(at,connectionId);
    await captureOpenRouterForecast(db,job,page,records,clock);
  }
  return {sql,connect,receipt,read,collect,beforeCapture(fn:()=>void){beforeCapture=fn;},
    get queries(){return queries;},[Symbol.dispose]:()=>sql.close()};
}

test('OpenRouter forecasts exact USD Activity credits through the last closed UTC date in a leap month',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('2024-01-31','999');
  f.receipt('2024-02-01','0');
  f.receipt('2024-02-02','0.00000000000000003');
  f.receipt('2024-02-03','0');
  f.receipt('2024-02-04','999');
  const start = await f.read('2024-02-01T23:59:59.999Z');
  assert.deepEqual(start.coverage,{state:'waiting_for_period',connection:{id:'one',label:'one'},expectedThrough:null,
    unavailableCurrencies:[],missingDates:[],adjustmentDates:[]});
  assert.deepEqual(start.rows,[]);
  const early = await f.read('2024-02-03T23:59:59.999Z');
  assert.equal(early.rows[0]?.observedDays,2);
  assert.equal(early.rows[0]?.reason,'insufficient_days');
  const before = f.sql.prepare('SELECT total_changes() AS count').get();
  const report = await f.read('2024-02-04T00:00:00.000Z');
  assert.deepEqual(f.sql.prepare('SELECT total_changes() AS count').get(),before);
  assert.deepEqual(report.coverage,{state:'ready',connection:{id:'one',label:'one'},expectedThrough:'2024-02-04',
    unavailableCurrencies:[],missingDates:[],adjustmentDates:[]});
  assert.deepEqual(report.rows,[{providerId:'openrouter',connectionId:'one',connectionLabel:'one',resourceId:'account',coverage:'account',
    metricId:metric,currency:'USD',method:'utc_daily_reported_cost_run_rate',sourceRef:activity,observedDays:3,
    observedThrough:'2024-02-04',lastObservedAt:'2024-02-04T00:00:00.000Z',quality:'forecast',reason:'projected',
    forecast:money('0.00000000000000029'),scenarioRange:{low:money('0.00000000000000003'),high:money('0.00000000000000081')},backtest:null}]);
  f.receipt('2024-02-02','0');
  assert.deepEqual((await f.read('2024-02-04')).rows[0]?.forecast,money('0'));
  assert.equal((await f.read('2024-03-01')).coverage.state,'waiting_for_period');
});

test('signed Activity adjustments count as observed and withhold the forecast, range and backtest',async () => {
  using f = fixture();
  f.connect('one');
  for (const [day,value] of [['01','1'],['02','-0.00000000000000001'],['03','4'],['04','-1']] as const) {
    f.receipt('2024-02-'+day,value);
  }
  const report = await f.read('2024-02-06');
  assert.equal(report.coverage.state,'ready');
  assert.deepEqual(report.coverage.missingDates,['2024-02-05']);
  assert.deepEqual(report.coverage.adjustmentDates,['2024-02-02','2024-02-04']);
  const row = report.rows[0]!;
  assert.equal(row.reason,'adjustments_present');
  assert.equal(row.quality,'unavailable');
  assert.equal(row.observedDays,4);
  assert.equal(row.forecast,null);
  assert.equal(row.scenarioRange,null);
  assert.equal(row.backtest,null);
});

test('only one saved OpenRouter account can supply a forecast, including a paused account',async () => {
  using f = fixture();
  f.connect('different','github');
  assert.equal((await f.read('2024-02-04')).coverage.state,'no_connection');
  f.connect('one'); f.connect('two');
  f.receipt('2024-02-01','0','one');
  f.receipt('2024-02-02','100','two');
  const ambiguous = await f.read('2024-02-04');
  assert.equal(ambiguous.coverage.state,'ambiguous_scope');
  assert.deepEqual(ambiguous.rows,[]);
  assert.equal((await f.read('2024-02-04','different')).coverage.state,'no_connection');
  const before = f.queries;
  assert.equal((await f.read('2024-02-04',null)).coverage.state,'no_connection');
  assert.equal(f.queries,before);
  const selected = await f.read('2024-02-04','one');
  assert.equal(selected.coverage.connection?.id,'one');
  assert.deepEqual(selected.coverage.missingDates,['2024-02-02','2024-02-03']);
  assert.equal(selected.rows[0]?.reason,'incomplete_history');
  assert.equal(selected.rows[0]?.observedThrough,'2024-02-02');
});

test('missing and incompatible receipt, ledger, and withdrawal evidence leave the date unavailable',async () => {
  using f = fixture();
  f.connect('one');
  const asOf = '2024-03-31T03:00:00.000Z';
  const none = await f.read(asOf);
  assert.equal(none.coverage.state,'unavailable');
  assert.deepEqual(none.coverage.unavailableCurrencies,['USD']);
  assert.equal(none.coverage.missingDates.length,30);
  assert.equal(none.coverage.missingDates.at(-1),'2024-03-30');
  assert.deepEqual(none.rows,[]);

  const date = '2024-03-01';
  for (const change of [
    `DELETE FROM openrouter_activity_receipts`, `DELETE FROM cost_records`,
    `UPDATE openrouter_activity_receipts SET credit_amount='10'`,
    `UPDATE openrouter_activity_receipts SET observed_at='2024-03-02T01:00:00.000Z'`,
    `UPDATE cost_records SET source_ref='https://openrouter.ai/api/v1/credits'`,
    `UPDATE cost_records SET metric_id='openrouter.daily_byok_inference_cost'`,
    `UPDATE cost_records SET billed_cost='1'`,
    `UPDATE cost_records SET mapping_version='openrouter/1'`,
    `UPDATE cost_records SET source_record_key='other-key'`
  ]) {
    f.receipt(date,'1');
    f.sql.exec(change);
    assert.deepEqual((await f.read(asOf)).coverage,none.coverage,change);
    f.sql.exec('DELETE FROM cost_records');
  }
  for (const [amount,observedAt] of [
    ['1e3','2024-03-02T00:00:00.000Z'],['1','2024-03-02T00:00:00Z'],
    ['1','2024-03-01T23:59:59.999Z'],['1','2024-03-31T03:00:00.001Z']
  ] as const) {
    f.receipt(date,amount,'one',observedAt);
    assert.deepEqual((await f.read(asOf)).coverage,none.coverage);
  }
  f.receipt(date,'1');
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,metric_id,grain,scope,completeness,observed_at)
    VALUES ('one',json_array('openrouter/activity_absence',?),'openrouter/activity_absence','provider_api',?,
      'USD',?,'daily','account','unknown',?)`).run(date,activity,metric,asOf);
  assert.equal((await f.read('2024-03-31T02:59:59.999Z')).rows[0]?.observedDays,1);
  assert.deepEqual((await f.read(asOf)).coverage,none.coverage);
});

test('Activity revisions do not create a score for a forecast OpenRouter never issued',async () => {
  using f = fixture();
  f.connect('one');
  for (const day of ['01','02','03']) f.receipt('2024-03-'+day,'2');
  assert.deepEqual((await f.read('2024-03-04T06:00:00.000Z')).rows[0]?.forecast,money('62'));

  f.receipt('2024-03-01','20','one','2024-03-04T18:00:00.000Z');
  f.receipt('2024-03-04','2','one','2024-03-05T06:00:00.000Z');
  const row = (await f.read('2024-03-05T06:00:00.000Z')).rows[0]!;
  assert.deepEqual(row.forecast,money('201.5'));
  assert.equal(row.backtest,null);
});

test('saved daily accuracy keeps the first issued prediction and updates with actual revisions',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('2024-03-01','2');
  f.receipt('2024-03-02','2');
  await f.collect('2024-03-03','2','2024-03-04T06:00:00.000Z');
  await f.collect('2024-03-01','20','2024-03-04T18:00:00.000Z',{history:true});
  await f.collect('2024-03-03','2','2024-03-04T19:00:00.000Z');
  await f.collect('2024-03-04','2','2024-03-05T06:00:00.000Z');
  assert.deepEqual((await f.read('2024-03-05T06:00:00.000Z')).rows[0]?.backtest,
    {scoredDays:1,meanAbsoluteError:money('0')});

  await f.collect('2024-03-04','8','2024-03-05T10:00:00.000Z',{history:true});
  assert.deepEqual((await f.read('2024-03-05T11:00:00.000Z')).rows[0]?.backtest,
    {scoredDays:1,meanAbsoluteError:money('6')});
  await f.collect('2024-03-04',null,'2024-03-05T12:00:00.000Z',{history:true});
  assert.equal((await f.read('2024-03-05T13:00:00.000Z')).rows[0]?.backtest,null);
  await f.collect('2024-03-04','0','2024-03-05T14:00:00.000Z',{history:true});
  assert.deepEqual((await f.read('2024-03-05T15:00:00.000Z')).rows[0]?.backtest,
    {scoredDays:1,meanAbsoluteError:money('2')});
});

test('March accuracy uses all 31 closed UTC outcomes and requires the original seven-day checkpoint',async () => {
  using f = fixture();
  f.connect('one');
  for (let day=1;day<=23;day++) f.receipt('2024-03-'+String(day).padStart(2,'0'),'2');
  await f.collect('2024-03-24','2','2024-03-25T07:00:00.000Z');
  for (let day=25;day<=30;day++) f.receipt('2024-03-'+day,'2');
  const april='2024-04-01T08:00:00.000Z';
  assert.equal((await f.read(april)).coverage.lastMonthBacktests,undefined);
  await f.collect('2024-03-31','4','2024-04-01T07:00:00.000Z');
  const report = await f.read(april);
  assert.equal(report.coverage.state,'waiting_for_period');
  assert.deepEqual(report.coverage.lastMonthBacktests,[{
    reportingPeriod:{timeZone:'UTC',periodStart:'2024-03-01',periodEnd:'2024-04-01'},
    forecastDate:'2024-03-25',issuedAt:'2024-03-25T07:00:00.000Z',remainingDays:7,
    forecast:money('62'),actual:money('64'),absoluteError:money('2')
  }]);
  f.connect('two');
  assert.equal((await f.read(april)).coverage.state,'ambiguous_scope');
  assert.equal((await f.read(april,'two')).coverage.lastMonthBacktests,undefined);
  await f.collect('2024-03-31',null,'2024-04-01T07:30:00.000Z',{history:true});
  assert.equal((await f.read(april,'one')).coverage.lastMonthBacktests,undefined);
  await f.collect('2024-03-31','4','2024-04-01T07:45:00.000Z',{history:true});
  assert.deepEqual((await f.read(april,'one')).coverage.lastMonthBacktests,report.coverage.lastMonthBacktests);
  f.sql.exec("UPDATE connections SET generation=generation+1 WHERE id='one'");
  assert.equal((await f.read(april,'one')).coverage.lastMonthBacktests,undefined);
});

test('forecast issuance rejects history, midnight rollover and concurrent changes to its training evidence',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('2024-03-01','2');
  f.receipt('2024-03-02','0');
  await f.collect('2024-03-03','2','2024-03-04T06:00:00.000Z',{history:true});
  const count = () => f.sql.prepare('SELECT count(*) AS count FROM issued_forecast_samples').get()!.count;
  assert.equal(count(),0);
  const rollover = ['2024-03-04T23:59:59.999Z','2024-03-05T00:00:00.000Z'];
  await f.collect('2024-03-03','2','2024-03-04T23:59:59.000Z',{clock:()=>rollover.shift()!});
  assert.equal(count(),0);
  assert.equal(rollover.length,0);

  f.beforeCapture(()=>f.receipt('2024-03-01','2','one','2024-03-05T06:00:00.001Z'));
  await f.collect('2024-03-04','1','2024-03-05T06:00:00.000Z');
  assert.equal(count(),0);
  f.beforeCapture(()=>{});
  await f.collect('2024-03-04','1','2024-03-05T07:00:00.000Z');
  assert.equal(count(),1);
});

test('a complete nonnegative series is required to issue an OpenRouter forecast',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('2024-02-01','0');
  await f.collect('2024-02-03','2','2024-02-04T06:00:00.000Z');
  const sample = () => f.sql.prepare('SELECT daily_amount,month_end_amount FROM issued_forecast_samples').get();
  assert.equal(sample(),undefined);
  f.receipt('2024-02-02','-1','one','2024-02-04T06:30:00.000Z');
  await f.collect('2024-02-03','2','2024-02-04T07:00:00.000Z');
  assert.equal(sample(),undefined);
  f.receipt('2024-02-02','0','one','2024-02-04T07:30:00.000Z');
  await f.collect('2024-02-03','2','2024-02-04T08:00:00.000Z');
  assert.deepEqual({...sample()},{daily_amount:'0.666666666666666667',month_end_amount:'19.333333333333333333'});
});
