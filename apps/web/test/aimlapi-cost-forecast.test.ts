import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { loadScopedUsageForecast } from '../src/lib/server/forecasts.ts';
import { captureAimlapiForecast, loadAimlapiCostForecast } from '../src/lib/server/aimlapi-cost-forecast.ts';

const payer='a'.repeat(64), other='b'.repeat(64);
const metric='aimlapi.daily_reported_model_cost';
const ref='https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions';
const money=(amount:string)=>({amount,currency:'USD'});
const midnight=(date:string)=>date+'T00:00:00.000Z';
const offset=(date:string,n:number)=>new Date(Date.parse(date)+n*86400000).toISOString().slice(0,10);

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const dir=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,dir),'utf8'));
  sql.limits.exprDepth=100;
  let race:(()=>void)|undefined;
  let skipRead:(sql:string,args:SQLInputValue[])=>boolean=()=>false;
  const reads:string[]=[];
  const plans:string[]=[];
  function prepare(query:string,args:SQLInputValue[]=[]) {
    return {
      bind:(...args:SQLInputValue[])=>prepare(query,args),
      all:async()=>{reads.push(query);plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail)));if (skipRead(query,args)) throw new Error('synthetic accuracy read failure');return {results:sql.prepare(query).all(...args)};},
      first:async()=>sql.prepare(query).get(...args)??null,
      run:async()=>sql.prepare(query).run(...args)
    };
  }
  const db={prepare,batch:async (writes:D1PreparedStatement[])=>{race?.();race=undefined;for (const s of writes) await s.run();}} as unknown as D1Database;
  function wallet(at:string,id='one',key=payer,gen=0) {
    const date=at.slice(0,10),posting=offset(date,-1);
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,last_attempt_at,last_collected_at,collection_sources)
      VALUES (?,'aimlapi',?,'connected',?,'2024-01-01',0,?,?,?) ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,
      status='connected',last_collected_at=excluded.last_collected_at,last_attempt_at=excluded.last_attempt_at`).run(id,id,gen,Date.parse(at),at,
        JSON.stringify(['aimlapi-wallet','aimlapi-model-charges'].map(id=>({id,status:'available'}))));
    sql.prepare(`INSERT OR REPLACE INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,
      collected_at,posting_date,debit_observed_at) VALUES (?,?,?,?,?,?,?)`).run(id,gen,key,at,at,posting,at);
    sql.prepare(`INSERT OR REPLACE INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account','aimlapi.wallet_balance','balance','10','money','USD','api','actual','account','complete',?)`).run(id,at);
  }
  function day(date:string,amount:string|null,at=midnight(offset(date,1)),id='one',key=payer,gen=0) {
    sql.prepare('INSERT OR REPLACE INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount) VALUES (?,?,?,?,?,?)')
      .run(id,gen,key,date,at,amount);
    if (amount!==null) sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
      billing_account_key,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,'USD',?,?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metric,key,date]),ref,key,date,midnight(date),midnight(offset(date,1)),amount,metric,at);
  }
  function read(at:string,id?:string|null) {
    const now=new Date(at), month=now.toISOString().slice(0,7)+'-01',end=new Date(Date.parse(month)+32*86400000).toISOString().slice(0,7)+'-01';
    return loadAimlapiCostForecast(db,now,month,end,id);
  }
  const issue=(at:string,clock=()=>at)=>captureAimlapiForecast(db,{connectionId:'one',generation:0,observedAt:at},clock);
  const samples=()=>sql.prepare('SELECT forecast_date,observed_days,daily_amount,month_end_amount FROM aimlapi_month_end_forecasts ORDER BY forecast_date').all().map(r=>({...r}));
  return {sql,db,wallet,day,read,reads,plans,issue,samples,failRead(fn:typeof skipRead){skipRead=fn;},beforeWrite(fn:()=>void){race=fn;},[Symbol.dispose]:()=>sql.close()};
}

test('AI/ML API projects only selected verified closed UTC model charges, including exact zero',async()=>{
  using f=fixture();
  const at='2024-02-04T00:01:00.000Z';
  assert.equal((await f.read(at)).coverage.state,'no_connection');
  f.wallet(at);f.day('2024-02-01','0');f.day('2024-02-02','0.00000000000000003');f.day('2024-02-03','0',at);
  f.day('2024-02-04','999'); f.day('2024-01-31','999');
  const result=await f.read(at);
  assert.deepEqual(result.coverage,{state:'ready',connection:{id:'one',label:'one'},expectedThrough:'2024-02-04',unavailableCurrencies:[],missingDates:[]});
  assert.ok(f.plans.some(line=>/SEARCH p USING PRIMARY KEY .*posting_date=/.test(line)),f.plans.join('\n'));
  assert.ok(f.plans.some(line=>/SEARCH m USING INDEX .*source_record_key=/.test(line)),f.plans.join('\n'));
  assert.ok(f.plans.some(line=>line.includes('aimlapi_model_cost_days_payer_day')));
  assert.ok(f.plans.some(line=>line.includes('aimlapi_wallet_forecast_charges_by_payer_day')));
  assert.deepEqual(result.rows,[{providerId:'aimlapi',connectionId:'one',connectionLabel:'one',resourceId:'account',coverage:'account',
    metricId:metric,currency:'USD',sourceRef:ref,method:'utc_daily_reported_cost_run_rate',observedThrough:'2024-02-04',
    lastObservedAt:at,observedDays:3,quality:'forecast',reason:'projected',forecast:money('0.00000000000000029'),
    scenarioRange:{low:money('0.00000000000000003'),high:money('0.00000000000000081')},backtest:null}]);
  f.wallet(at,'peer');
  assert.equal((await f.read(at)).coverage.state,'ambiguous_scope');
  assert.deepEqual((await f.read(at,'one')).rows,result.rows);
  assert.equal((await f.read(at,'peer')).coverage.missingDates.length,3);
  f.day('2024-02-02','0',at);
  assert.deepEqual((await f.read(at,'one')).rows[0]?.forecast,money('0'));
  f.wallet(at,'one',other);
  assert.deepEqual((await f.read(at,'one')).rows,[]);
});

test('AI/ML API resolves active scopes, waits for three days, and preserves current projections if scoring is unavailable',async t=>{
  using f=fixture();
  const at='2024-02-04T01:00:00.000Z';
  f.wallet('2024-02-02T01:00:00.000Z');f.day('2024-02-01','2');
  assert.equal((await f.read('2024-02-02T01:00:00.000Z')).rows[0]?.reason,'insufficient_days');
  f.wallet(at);f.wallet(at,'paused');
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='paused'");
  assert.equal((await f.read(at,'paused')).coverage.state,'no_connection');
  f.day('2024-02-02','2');f.day('2024-02-03','2',at);
  t.mock.method(console,'warn',()=>{});
  f.failRead(query=>query.includes('FROM aimlapi_month_end_forecasts'));
  const row=(await f.read(at)).rows[0];
  assert.deepEqual(row?.forecast,money('58'));
  assert.equal(row.backtest,null);
});

test('AI/ML API withholds malformed and contradicted days without borrowing from another credential',async()=>{
  using f=fixture();
  const at='2024-02-04T02:00:00.000Z';
  f.wallet(at);f.wallet(at,'peer');
  for (const date of ['2024-02-01','2024-02-02','2024-02-03']) f.day(date,'3');
  const gap=async(expected:string[])=>assert.deepEqual((await f.read(at,'one')).coverage.missingDates,expected);
  for (const change of ["billing_currency='EUR'","billed_cost='45'","source_type='manual'","scope='resource'","mapping_version='aimlapi/1'",
    "charge_period_end='2024-02-03T10:00:00.000Z'","reported_cost='44'","observed_at='2024-02-04T03:00:00.000Z'"]) {
    f.sql.exec('SAVEPOINT corrupt');
    f.sql.exec("UPDATE cost_records SET "+change+" WHERE reported_date='2024-02-02'");
    await gap(['2024-02-02']);
    f.sql.exec('ROLLBACK TO corrupt; RELEASE corrupt');
  }
  f.day('2024-02-02',null,at,'peer');
  await gap(['2024-02-02']);
  f.day('2024-02-02','3',at,'peer');
  await gap([]);
  f.sql.exec("UPDATE cost_records SET reported_cost='12' WHERE connection_id='peer'");
  await gap(['2024-02-02']);
  f.sql.exec("UPDATE connections SET generation=1 WHERE id='peer'");
  await gap([]);
  f.wallet(at,'peer',payer,1);
  await gap([]);
  // A future ownership receipt cannot make an unproven peer charge contradict today's evidence.
  f.wallet(at,'peer',other,1);
  f.day('2024-02-02','12','2024-02-04T03:00:00.000Z','peer',payer,1);
  f.sql.exec("UPDATE cost_records SET observed_at='2024-02-04T01:00:00.000Z' WHERE connection_id='peer'");
  await gap([]);
  f.day('2024-02-02',null,at);
  await gap(['2024-02-02']);
});

test('AI/ML API issues an immutable forecast only from the committed latest debit and revalidated training series',async()=>{
  using f=fixture();
  const at='2024-02-04T01:00:00.000Z';
  f.wallet(at);f.day('2024-02-01','1');f.day('2024-02-02','2');f.day('2024-02-03','3');
  await f.issue(at);
  assert.deepEqual(f.samples(),[]);
  f.day('2024-02-03','3',at);
  await f.issue(at,()=> '2024-02-05T00:00:00.000Z');
  assert.deepEqual(f.samples(),[]);
  f.beforeWrite(()=>f.day('2024-02-01','4',at));
  await f.issue(at);
  assert.deepEqual(f.samples(),[]);
  f.day('2024-02-01','1',at);
  f.sql.exec(`UPDATE connections SET status='pending',last_collected_at=NULL,collection_started_at='2024-02-04T00:59:00.000Z',
    collection_cursor='aiml:2024-02-03:' || lower(hex(zeroblob(32))) || ':0:s'`);
  assert.deepEqual((await f.read(at)).rows,[]);
  await f.issue(at);
  const first=[{forecast_date:'2024-02-04',observed_days:3,daily_amount:'2',month_end_amount:'58'}];
  assert.deepEqual(f.samples(),first);
  f.day('2024-02-01','8',at);
  await f.issue(at);
  assert.deepEqual(f.samples(),first);
  const later='2024-02-05T01:00:00.000Z';
  f.wallet(later);f.day('2024-02-04','9',later);
  assert.deepEqual((await f.read(later)).rows[0]?.backtest,{scoredDays:1,meanAbsoluteError:money('7')});
});

test('AI/ML API never issues from future receipts, a raced peer tombstone, or a transaction after midnight',async()=>{
  using f=fixture();
  const at='2024-02-04T23:58:00.000Z',late='2024-02-04T23:59:00.000Z',midnight='2024-02-05T00:00:00.000Z';
  f.wallet(at);f.wallet(at,'peer');
  f.day('2024-02-01','2',late);f.day('2024-02-02','2');f.day('2024-02-03','2',at);
  await f.issue(at,()=>late);
  assert.deepEqual(f.samples(),[]);
  f.day('2024-02-01','2',at);
  let times=[at,midnight];
  await f.issue(at,()=>times.shift()!);
  assert.deepEqual(f.samples(),[]);
  f.beforeWrite(()=>f.day('2024-02-01',null,late,'peer'));
  times=[at,late];
  await f.issue(at,()=>times.shift()!);
  assert.deepEqual(f.samples(),[]);
  f.day('2024-02-01','2',late,'peer');
  await f.issue(at,()=>late);
  assert.equal(f.samples().length,1);
});

test('AI/ML API scores only last month’s issued seven-day checkpoint against a complete same-generation payer',async()=>{
  using f=fixture();
  const issued='2024-02-23T02:00:00.000Z',now='2024-03-01T01:00:00.000Z';
  f.wallet(issued);
  for (let i=0;i<22;i++) f.day(offset('2024-02-01',i),'2',issued);
  await f.issue(issued);
  f.wallet(now);
  for (let i=22;i<29;i++) f.day(offset('2024-02-01',i),'3',now);
  const report=await f.read(now);
  assert.equal(report.coverage.state,'waiting_for_period');
  assert.deepEqual(report.coverage.lastMonthBacktests,[{reportingPeriod:{timeZone:'UTC',periodStart:'2024-02-01',periodEnd:'2024-03-01'},
    forecastDate:'2024-02-23',issuedAt:issued,remainingDays:7,forecast:money('58'),actual:money('65'),absoluteError:money('7')}]);
  f.failRead((query,args)=>query.includes('FROM scope LEFT JOIN accounts') && args.includes('2024-02-01'));
  const warn=test.mock.method(console,'warn',()=>{});
  assert.equal((await f.read(now)).coverage.lastMonthBacktests,undefined);
  warn.mock.restore();
  f.failRead(()=>false);
  f.day('2024-02-11',null,now);
  assert.equal((await f.read(now)).coverage.lastMonthBacktests,undefined);
  f.wallet(now,'one',payer,1);
  assert.equal((await f.read(now)).coverage.lastMonthBacktests,undefined);
});


test('scoped AI/ML API uses the accepted wallet debits for both parts of the forecast',async()=>{
  using f=fixture();
  const at='2024-02-04T00:01:00.000Z';
  f.wallet(at); f.wallet(at,'peer',other);
  f.day('2024-02-01','0'); f.day('2024-02-02','0.00000000000000003'); f.day('2024-02-03','0',at);
  f.day('2024-02-03','100',at,'peer',other);
  const {rows:[row]}=await loadScopedUsageForecast(f.db,{providerId:'aimlapi',connectionId:'one',now:new Date(at)});
  assert.equal(row?.connectionId,'one');
  assert.equal(row.modelObservedThrough,'2024-02-04');
  assert.deepEqual(row.observedSubtotal,money('0.00000000000000003'));
  assert.deepEqual(row.estimatedRemainder,money('0.00000000000000026'));
  assert.deepEqual(row.forecast,money('0.00000000000000029'));
  assert.equal(f.reads.length,2);
});
