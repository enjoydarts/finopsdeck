import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { applyCostAnomalyAssessment, nextCostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';
import { loadVercelCostIncidentAssessment } from '../src/lib/server/vercel-cost-anomaly-tracking.ts';

const resource='team/team_fixture';
const payer=await accountKey('vercel',resource);
const date=(offset:number)=>new Date(Date.parse('2026-03-08')+offset*86_400_000).toISOString().slice(0,10);
const metric=(sku:string)=>vercelBilledMetric+'/'+payer+'/sku/'+encodeURIComponent(sku);
type Amounts=Record<string,number>;

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const directory=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(directory).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,directory),'utf8'));
  }
  sql.limits.exprDepth=100;
  sql.limits.sqlLength=100_000;
  let now=pacificDay(date(0)).periodEnd;
  sql.function('fixture_now',()=>now);
  function prepare(query:string,bindings:SQLInputValue[]=[]) {
    const statement=sql.prepare(query.replaceAll("strftime('%Y-%m-%dT%H:%M:%fZ','now')",'fixture_now()'));
    return {bind:(...args:SQLInputValue[])=>prepare(query,args),first:()=>statement.get(...bindings) ?? null,
      all:()=>({results:statement.all(...bindings)}),run:()=>({meta:statement.run(...bindings)})};
  }
  let beforeBatch:(()=>void)|undefined;
  const db={prepare,batch:(writes:ReturnType<typeof prepare>[])=>{
    beforeBatch?.();
    beforeBatch=undefined;
    sql.exec('BEGIN');
    try {
      const results=writes.map(write=>write.run());
      sql.exec('COMMIT');
      return results;
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
      ('local','vercel','Primary','connected','2026-01-01',0),('peer','vercel','Sibling','connected','2026-01-01',0);
    INSERT INTO admin VALUES (1,'hash','https://example.test','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','one','cipher',1),('discord','two','cipher',1)`);
  let connection='local';
  function select(id:string,enabled=true) {
    connection=id;
    sql.prepare('UPDATE cost_anomaly_notification_settings SET enabled=1,vercel_connection_id=?,vercel_product_connection_id=? WHERE id=1')
      .run(id,enabled?id:null);
  }
  function charge(offset:number,amounts:Amounts,detail=true,kind='usage',revision?:string) {
    const {date:day,periodStart,periodEnd}=pacificDay(date(offset));
    const at=revision ?? periodEnd;
    const key=JSON.stringify([vercelBilledMetric,resource,'USD',periodStart,periodEnd]);
    const products=Object.entries(amounts).map(([id,value])=>({id,label:id,amount:String(value)}));
    const total=String(Object.values(amounts).reduce((sum,value)=>sum+value,0));
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,focus_input_version,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,
      grain,scope,completeness,observed_at) VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(connection,key,vercelChargeDocs,payer,periodStart,periodEnd,day,total,vercelBilledMetric,at);
    sql.prepare(`INSERT OR REPLACE INTO vercel_daily_charge_provenance
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,charge_kind) VALUES (?,?,?,?,?,?)`)
      .run(connection,key,at,payer,total,kind);
    if (detail) sql.prepare(`INSERT OR REPLACE INTO vercel_daily_cost_breakdowns
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products) VALUES (?,?,?,?,?,?)`)
      .run(connection,key,at,payer,total,JSON.stringify(products));
    return {day,at,key,total};
  }
  function baseline(total=10) { for (let i=-7;i<0;i++) charge(i,{base:total}); }
  async function pending(offset:number,amounts:Amounts,detail=true) {
    const {day,at,key,total}=charge(offset,amounts,detail);
    now=at;
    sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
       pending_token,pending_at,pending_source_record_key,pending_reported_cost,pending_billing_account_key)
      VALUES (?,?,'USD',?,(SELECT generation FROM connections WHERE id=?),?,?,?,?,?)
      ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,pending_generation=excluded.pending_generation,
       pending_token=excluded.pending_token,pending_at=excluded.pending_at,pending_source_record_key=excluded.pending_source_record_key,
       pending_reported_cost=excluded.pending_reported_cost,pending_billing_account_key=excluded.pending_billing_account_key`)
      .run(connection,vercelBilledMetric,day,connection,'receipt-'+day,at,key,total,payer);
    return nextCostAnomalyPending(db,new Date(now));
  }
  async function score(offset:number,amounts:Amounts,detail=true) {
    const work=await pending(offset,amounts,detail);
    assert.ok(work);
    const report=await loadVercelCostIncidentAssessment(db,work,new Date(now));
    assert.ok(report?.account);
    return applyCostAnomalyAssessment(db,work,report.account,{assessedAt:now,vercelEvidence:report});
  }
  const rows=(query:string)=>sql.prepare(query).all().map(row=>({...row}));
  const incidents=()=>rows('SELECT metric_id AS metric,healthy_days AS healthy,resolved_day AS resolved FROM cost_anomaly_incidents ORDER BY metric_id');
  const notices=()=>rows('SELECT channel,metric_id AS metric FROM notification_outbox JOIN cost_anomaly_incidents ON cost_anomaly_incidents.id=anomaly_incident_id ORDER BY channel');
  return {sql,select,charge,baseline,pending,score,rows,incidents,notices,beforeBatch:(f:()=>void)=>{beforeBatch=f;},
    setClock:(at:string)=>{now=at;},[Symbol.dispose]:()=>sql.close()};
}

test('a flat Vercel payer opens ranked SKU incidents with one notification per channel and one shared payer day',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  assert.equal(await f.score(0,{'edge/cache':3,gpu:7}),'assessed');
  assert.deepEqual(f.incidents(),[{metric:metric('edge/cache'),healthy:0,resolved:null},{metric:metric('gpu'),healthy:0,resolved:null}]);
  assert.deepEqual(f.notices(),[{channel:'discord',metric:metric('gpu')},{channel:'slack',metric:metric('gpu')}]);
  f.select('peer');
  assert.equal(await f.pending(0,{'edge/cache':3,gpu:7}),null);
});

test('the account opening suppresses all same-day product notices',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  assert.equal(await f.score(0,{gpu:25}),'opened');
  assert.deepEqual(f.incidents().map(row=>row.metric),[vercelBilledMetric,metric('gpu')]);
  assert.deepEqual(f.notices(),[{channel:'discord',metric:vercelBilledMetric},{channel:'slack',metric:vercelBilledMetric}]);
});

test('open products recover after two consecutive complete healthy days even after account history expires',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{gpu:25});
  f.select('peer');
  await f.score(32,{base:10});
  const peerProgress=()=>f.rows(`SELECT last_assessed_day,vercel_product_assessed_day,vercel_product_assessed_generation,
    vercel_product_billing_account_key FROM cost_anomaly_progress WHERE connection_id='peer'`);
  assert.deepEqual(peerProgress(),[{last_assessed_day:null,vercel_product_assessed_day:date(32),
    vercel_product_assessed_generation:0,vercel_product_billing_account_key:payer}]);
  assert.deepEqual(f.incidents(),[{metric:vercelBilledMetric,healthy:0,resolved:null},{metric:metric('gpu'),healthy:1,resolved:null}]);
  await f.score(33,{base:10},false);
  await f.score(34,{base:10});
  assert.equal(f.incidents()[1]?.healthy,1);
  f.sql.exec("UPDATE connections SET generation=generation+1 WHERE id='peer'");
  await f.score(35,{base:10});
  assert.deepEqual(peerProgress(),[{last_assessed_day:null,vercel_product_assessed_day:date(35),
    vercel_product_assessed_generation:1,vercel_product_billing_account_key:payer}]);
  assert.equal(f.incidents()[1]?.healthy,1);
  await f.score(36,{base:10});
  assert.deepEqual(f.incidents(),[{metric:vercelBilledMetric,healthy:0,resolved:null},{metric:metric('gpu'),healthy:2,resolved:date(36)}]);
  f.select('local');
  assert.equal(await f.pending(36,{base:10}),null);
});

test('a changed SKU distribution, restored detail, changed healthy state or threshold leaves the pending claim retryable',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  f.beforeBatch(()=>f.charge(0,{base:10}));
  assert.equal(await f.score(0,{gpu:10}),'stale');
  assert.deepEqual(f.incidents(),[]);
  f.beforeBatch(()=>f.charge(0,{gpu:10}));
  f.sql.exec('DELETE FROM vercel_daily_cost_breakdowns WHERE observed_at=(SELECT max(observed_at) FROM vercel_daily_cost_breakdowns)');
  assert.equal(await f.score(0,{gpu:10},false),'stale');
  assert.deepEqual(f.incidents(),[]);
  await f.score(0,{gpu:10});
  await f.score(1,{base:10});
  f.beforeBatch(()=>f.sql.exec('UPDATE cost_anomaly_incidents SET healthy_days=0'));
  assert.equal(await f.score(2,{base:10}),'stale');
  assert.equal(f.incidents()[0]?.resolved,null);
  f.beforeBatch(()=>f.sql.exec("INSERT INTO cost_anomaly_thresholds VALUES ('USD','100',5000,'revision')"));
  assert.equal(await f.score(2,{base:10}),'stale');
  f.beforeBatch(()=>f.select('local',false));
  assert.equal(await f.score(2,{base:10}),'stale');
  assert.equal(await f.score(2,{base:10}),'assessed');
  assert.equal(f.incidents()[0]?.healthy,0);
});

test('the previously counted day must still be a usage-only receipt on the same connection',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{gpu:10});
  await f.score(1,{base:10});
  f.charge(1,{base:10},true,'adjustment');
  await f.score(2,{base:10});
  assert.equal(f.incidents()[0]?.healthy,1);
  f.select('peer');
  f.baseline();
  f.charge(0,{gpu:10});
  f.charge(2,{base:10});
  await f.score(3,{base:10});
  assert.equal(f.incidents()[0]?.healthy,1);
  await f.score(4,{base:10});
  assert.equal(f.incidents()[0]?.resolved,date(4));
});

test('a payer keeps the 32 largest USD increases and can reuse resolved slots',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline(820);
  const skus=Array.from({length:40},(_,i)=>'sku-'+String(i+1).padStart(2,'0'));
  await f.score(0,Object.fromEntries(skus.map((key,i)=>[key,i+1])));
  assert.deepEqual(f.incidents().map(row=>row.metric),skus.slice(8).map(metric));
  assert.deepEqual(f.notices().map(row=>row.metric),[metric('sku-40'),metric('sku-40')]);
  await f.score(1,{base:820});
  await f.score(2,{new:820});
  assert.equal(f.incidents().filter(row=>row.resolved===date(2)).length,32);
  assert.deepEqual(f.incidents().filter(row=>row.resolved===null),[{metric:metric('new'),healthy:0,resolved:null}]);
});

test('a Pacific midnight crossing during the product claim leaves the pending date untouched',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  f.beforeBatch(()=>f.setClock(pacificDay(date(1)).periodEnd));
  assert.equal(await f.score(0,{gpu:10}),'stale');
  assert.deepEqual(f.incidents(),[]);
  assert.deepEqual(f.rows('SELECT pending_day FROM cost_anomaly_progress'),[{pending_day:date(0)}]);
});

test('unavailable SKU detail preserves an active account recovery and never advances product health',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{gpu:25});
  assert.equal(await f.score(1,{base:10},false),'assessed');
  assert.equal(await f.score(2,{base:10},false),'resolved');
  assert.deepEqual(f.incidents(),[{metric:vercelBilledMetric,healthy:2,resolved:date(2)},{metric:metric('gpu'),healthy:0,resolved:null}]);
});

test('enabling SKU monitoring or revising the account history before commit keeps the original pending receipt',async()=>{
  using f=fixture();
  f.select('local',false);
  f.baseline();
  f.beforeBatch(()=>f.select('local'));
  assert.equal(await f.score(0,{gpu:25}),'stale');
  f.beforeBatch(()=>f.charge(-1,{base:10},true,'non_usage'));
  assert.equal(await f.score(0,{gpu:25}),'stale');
  assert.deepEqual(f.incidents(),[]);
  assert.deepEqual(f.notices(),[]);
  assert.deepEqual(f.rows('SELECT pending_day,pending_token FROM cost_anomaly_progress'),
    [{pending_day:date(0),pending_token:'receipt-'+date(0)}]);
});

for (const sameSpend of [true,false]) {
  test(sameSpend ? 'a fresh usage receipt confirms the previously counted healthy SKU day'
    : 'a revised SKU distribution above the opening baseline breaks a previously counted streak',async()=>{
    using f=fixture();
    f.select('local');
    f.baseline();
    await f.score(0,{gpu:10});
    await f.score(1,{base:10});
    const revised=new Date(Date.parse(pacificDay(date(1)).periodEnd)+60_000).toISOString();
    f.charge(1,sameSpend ? {base:10} : {gpu:10},true,'usage',revised);
    await f.score(2,{base:10});
    assert.deepEqual(f.incidents(),[{metric:metric('gpu'),healthy:sameSpend ? 2 : 1,resolved:sameSpend ? date(2) : null}]);
  });
}

test('a verified SKU partition without an incident records its payer but leaves a sparse day available for later account evidence',async()=>{
  using f=fixture();
  f.select('local');
  assert.equal(await f.score(0,{base:10}),'assessed');
  assert.deepEqual(f.rows('SELECT vercel_product_assessed_day,last_assessed_day FROM cost_anomaly_progress'),
    [{vercel_product_assessed_day:date(0),last_assessed_day:null}]);
  assert.deepEqual(f.rows('SELECT last_assessed_day FROM vercel_cost_anomaly_assessed_days'),[]);
  assert.deepEqual(f.incidents(),[]);
});
