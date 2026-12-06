import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import { applyCostAnomalyAssessment, nextCostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';
import { loadMoonshotCostIncidentAssessment } from '../src/lib/server/moonshot-cost-anomalies.ts';

const payer='d'.repeat(64);
const opening='2026-11-28';
const day=(n:number)=>new Date(Date.parse(opening)+n*86_400_000).toISOString().slice(0,10);
const identity=(name:string)=>'product/API/Text/'+name;
type Amounts=Record<string,number>;

function fixture(){
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(n=>n.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  sql.limits.exprDepth=100;
  sql.limits.sqlLength=100_000;
  let clock=moonshotReportingDay(opening).readyAt;
  sql.function('test_now',()=>clock);
  function prepare(query:string,args:SQLInputValue[]=[]){
    const statement=sql.prepare(query.replaceAll("date('now','-23 hours')","date(test_now(),'-23 hours')"));
    return {
      bind:(...values:SQLInputValue[])=>prepare(query,values),
      first:()=>statement.get(...args)??null,
      all:()=>({results:statement.all(...args)}),
      run:()=>({meta:statement.run(...args)})
    };
  }
  let beforeBatch:(()=>void)|undefined;
  const db={prepare,batch(statements:ReturnType<typeof prepare>[]){
    beforeBatch?.();
    beforeBatch=undefined;
    sql.exec('BEGIN');
    try{
      const results=statements.map(stmt=>stmt.run());
      sql.exec('COMMIT');
      return results;
    }catch(err){
      sql.exec('ROLLBACK');
      throw err;
    }
  }} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('local','moonshot','Kimi','connected','2026-01-01',0),('peer','moonshot','Sibling','connected','2026-01-01',0);
    INSERT INTO admin VALUES (1,'hash','https://example.test','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','one','cipher',1),('discord','two','cipher',0);`);
  let connectionId='local';
  function select(id:string,products=true){
    connectionId=id;
    sql.prepare(`UPDATE cost_anomaly_notification_settings SET enabled=1,moonshot_connection_id=?,moonshot_product_connection_id=? WHERE id=1`)
      .run(id,products?id:null);
  }
  function bill(n:number,amounts:Amounts,detail=true,owner=payer,observedAt?:string){
    const date=day(n);
    const {periodStart,periodEnd,readyAt:publishedAt}=moonshotReportingDay(date);
    const readyAt=observedAt ?? publishedAt;
    const key=JSON.stringify([moonshotDailyCharge,owner,date]);
    const total=String(Object.values(amounts).reduce((a,b)=>a+b,0));
    sql.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at) VALUES (?,?,'CNY',?)
      ON CONFLICT(connection_id) DO UPDATE SET billing_account_key=excluded.billing_account_key,
        currency=excluded.currency,observed_at=excluded.observed_at WHERE moonshot_forecast_payers.observed_at<=excluded.observed_at`)
      .run(connectionId,owner,readyAt);
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,
      grain,scope,completeness,observed_at) VALUES (?,?,'moonshot/1','provider_api',
      'https://platform.kimi.com/docs/admin-api/billing-daily-bills',?,'CNY',?,?,?,?,?,'daily','account','complete',?)`)
      .run(connectionId,key,owner,periodStart,periodEnd,date,total,moonshotDailyCharge,readyAt);
    if(detail){
      const products=Object.entries(amounts).map(([name,value])=>({id:identity(name),label:'API · Text · '+name,
        amount:String(value),cash:String(value),voucher:'0'}));
      sql.prepare(`INSERT OR REPLACE INTO moonshot_daily_product_receipts(connection_id,source_record_key,observed_at,
        billing_account_key,currency,reported_date,charge_period_start,charge_period_end,reported_cost,proof)
        VALUES (?,?,?,?,'CNY',?,?,?,?,?)`).run(connectionId,key,readyAt,owner,date,periodStart,periodEnd,total,
          JSON.stringify({cash:total,voucher:'0',products}));
    }
    return {date,readyAt,key,total};
  }
  async function pending(n:number,amounts:Amounts,detail=true,owner=payer){
    const {date,readyAt,key,total}=bill(n,amounts,detail,owner);
    clock=readyAt;
    sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
      pending_token,pending_at,pending_source_record_key,pending_reported_cost,pending_billing_account_key)
      VALUES (?,?,'CNY',?,(SELECT generation FROM connections WHERE id=?),?,?,?,?,?)
      ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,pending_generation=excluded.pending_generation,
        pending_token=excluded.pending_token,pending_at=excluded.pending_at,pending_source_record_key=excluded.pending_source_record_key,
        pending_reported_cost=excluded.pending_reported_cost,pending_billing_account_key=excluded.pending_billing_account_key`)
      .run(connectionId,moonshotDailyCharge,date,connectionId,'token-'+date,readyAt,key,total,owner);
    return nextCostAnomalyPending(db,new Date(readyAt));
  }
  async function score(n:number,amounts:Amounts,detail=true){
    const work=await pending(n,amounts,detail);
    assert.ok(work);
    const report=await loadMoonshotCostIncidentAssessment(db,work,new Date(work.observedThrough));
    assert.ok(report);
    return applyCostAnomalyAssessment(db,work,report.account,{assessedAt:work.observedThrough,moonshotEvidence:report});
  }
  const rows=(query:string,...args:SQLInputValue[])=>sql.prepare(query).all(...args).map(row=>({...row}));
  const incidents=()=>rows('SELECT metric_id AS metric,healthy_days AS healthy,resolved_day AS resolved FROM cost_anomaly_incidents ORDER BY metric_id');
  const notices=()=>rows('SELECT n.channel,i.metric_id AS metric FROM notification_outbox n JOIN cost_anomaly_incidents i ON i.id=n.anomaly_incident_id');
  function baseline(owner=payer){for(let n=-7;n<0;n++) bill(n,{Base:10},true,owner);}
  return {sql,db,select,bill,pending,score,setClock:(value:string)=>{clock=value;},rows,incidents,notices,baseline,beforeBatch:(callback:()=>void)=>{beforeBatch=callback;},
    [Symbol.dispose]:()=>sql.close()};
}

const metric=(name:string)=>moonshotDailyCharge+'/'+payer+'/'+identity(name);

test('a normal Kimi organization opens independently ranked native product episodes and alerts one enabled channel',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  assert.equal(await f.score(0,{A:3,B:7}),'assessed');
  assert.deepEqual(f.incidents(),[ {metric:metric('A'),healthy:0,resolved:null},{metric:metric('B'),healthy:0,resolved:null} ]);
  assert.deepEqual(f.notices(),[{channel:'slack',metric:metric('B')}]);
  const [{opening_assessment:raw}]=f.rows("SELECT opening_assessment FROM cost_anomaly_incidents WHERE metric_id=?",metric('B'));
  const {kind,expected,observed,delta,currency}=JSON.parse(String(raw));
  assert.deepEqual([kind,expected,observed,delta,currency],['new_spend','0','7','7','CNY']);
  f.select('peer');
  f.baseline();
  assert.equal(await f.pending(0,{A:3,B:7}),null);
  assert.equal(await f.score(1,{A:3,B:7}),'assessed');
  assert.equal(f.incidents().length,2);
});

test('a same-day Kimi account opening takes notice priority over the product',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  assert.equal(await f.score(0,{A:25}),'opened');
  assert.equal(f.incidents().length,2);
  assert.deepEqual(f.notices(),[{channel:'slack',metric:moonshotDailyCharge}]);
});

test('missing product partitions, corrected prior products, and a key change cannot complete a recovery streak',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{A:10});
  const state=()=>f.incidents().find(r=>r.metric===metric('A'));
  await f.score(1,{Base:10});
  assert.equal(state()?.healthy,1,'absent product in a complete split is zero');
  await f.score(2,{Base:10},false);
  assert.deepEqual(state(),{metric:metric('A'),healthy:1,resolved:null});
  await f.score(3,{Base:10});
  assert.equal(state()?.healthy,1);
  f.bill(3,{A:10});
  await f.score(4,{Base:10});
  assert.equal(state()?.healthy,1,'fresh prior-day amount exceeds the opening baseline');
  f.select('peer');
  for(let n=-7;n<=4;n++) f.bill(n,n===0 || n===3?{A:10}:{Base:10});
  await f.score(5,{Base:10});
  assert.equal(state()?.healthy,1,'a different selected credential starts its own streak');
  await f.score(6,{Base:10});
  assert.deepEqual(state(),{metric:metric('A'),healthy:2,resolved:day(6)});
});

test('changed product evidence preserves the pending day for retry without opening an account or duplicate notice',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  f.beforeBatch(()=>f.bill(0,{B:25}));
  assert.equal(await f.score(0,{A:25}),'stale');
  assert.deepEqual(f.incidents(),[]);
  assert.deepEqual(f.notices(),[]);
  assert.equal(f.rows('SELECT pending_day FROM cost_anomaly_progress')[0]?.pending_day,day(0));
  assert.equal(await f.score(0,{B:25}),'opened');
  assert.deepEqual(f.incidents().map(row=>row.metric),[moonshotDailyCharge,metric('B')]);
  assert.equal(f.notices().length,1);
});

test('crossing Shanghai publication inside the pending write leaves the old product assessment uncommitted',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  f.beforeBatch(()=>f.setClock(moonshotReportingDay(day(1)).readyAt));
  assert.equal(await f.score(0,{A:10}),'stale');
  assert.deepEqual(f.incidents(),[]);
  assert.equal(f.rows('SELECT pending_day FROM cost_anomaly_progress')[0]?.pending_day,day(0));
});

test('a changed active recovery count, paused connection, or changed selection prevents the staged product write',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{A:10});
  await f.score(1,{Base:10});
  f.beforeBatch(()=>f.sql.prepare('UPDATE cost_anomaly_incidents SET healthy_days=0 WHERE metric_id=?').run(metric('A')));
  assert.equal(await f.score(2,{Base:10}),'stale');
  assert.equal(await f.score(2,{Base:10}),'assessed');
  assert.deepEqual(f.incidents(),[{metric:metric('A'),healthy:1,resolved:null}]);
  f.beforeBatch(()=>f.sql.exec("UPDATE connections SET status='paused' WHERE id='local'"));
  assert.equal(await f.score(3,{Base:10}),'stale');
  f.sql.exec("UPDATE connections SET status='connected' WHERE id='local'");
  f.beforeBatch(()=>f.select('local',false));
  assert.equal(await f.score(3,{Base:10}),'stale');
  assert.equal(await f.score(3,{Base:10}),'assessed','the account can proceed after product monitoring is disabled');
  assert.deepEqual(f.incidents(),[{metric:metric('A'),healthy:1,resolved:null}]);
});

test('a still-visible opening can recover from two confirmed days after the old baseline has aged out',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{A:10});
  assert.equal(await f.score(32,{Base:10}),'assessed');
  assert.deepEqual(f.incidents(),[{metric:metric('A'),healthy:1,resolved:null}]);
  assert.equal(await f.score(33,{Base:10}),'assessed');
  assert.deepEqual(f.incidents(),[{metric:metric('A'),healthy:2,resolved:day(33)}]);
  assert.equal(f.rows('SELECT last_assessed_day FROM moonshot_cost_anomaly_assessed_days')[0]?.last_assessed_day,day(0));
});

test('each Kimi payer has its own episodes and switching payers cannot advance an existing recovery',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{A:10});
  const other='e'.repeat(64);
  f.select('peer');
  f.baseline(other);
  const pending=await f.pending(0,{A:10},true,other);
  assert.ok(pending);
  const report=await loadMoonshotCostIncidentAssessment(f.db,pending,new Date(pending.observedThrough));
  assert.ok(report);
  await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:pending.observedThrough,moonshotEvidence:report});
  assert.deepEqual(f.incidents(),[{metric:metric('A'),healthy:0,resolved:null},
    {metric:moonshotDailyCharge+'/'+other+'/'+identity('A'),healthy:0,resolved:null}]);
});

test('the opening limit ranks all current products before truncating and active episodes can free slots',async()=>{
  using f=fixture();
  f.select('local');
  const names=Array.from({length:40},(_,i)=>'K'+String(i+1).padStart(2,'0'));
  for(let i=-7;i<0;i++) f.bill(i,{Base:820});
  const many=Object.fromEntries(names.map((name,i)=>[name,i+1]));
  await f.score(0,many);
  assert.deepEqual(f.incidents().map(r=>r.metric),names.slice(8).map(metric));
  assert.deepEqual(f.notices(),[{channel:'slack',metric:metric('K40')}]);
  await f.score(1,{Base:820});
  await f.score(2,{New:820});
  assert.equal(f.incidents().filter(r=>r.resolved===day(2)).length,32);
  assert.deepEqual(f.incidents().filter(r=>r.resolved===null),[{metric:metric('New'),healthy:0,resolved:null}]);
});

test('a newly confirmed downward correction after the opening supplies the first healthy product date',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  await f.score(0,{A:10});
  await f.score(1,{A:10});
  const corrected=new Date(Date.parse(moonshotReportingDay(day(1)).readyAt)+60_000).toISOString();
  f.bill(1,{Base:10},true,payer,corrected);
  await f.score(2,{Base:10});
  assert.deepEqual(f.incidents(),[{metric:metric('A'),healthy:2,resolved:day(2)}]);
});

test('an inference-only key cannot open products from retained organization bills and a current payer',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  const pending=await f.pending(0,{A:10});
  assert.ok(pending);
  const inference=()=>f.sql.prepare('UPDATE connections SET collection_sources=? WHERE id=?')
    .run(JSON.stringify([{id:'moonshot-inference-balance',status:'available'}]),'local');
  const score=async()=>{
    const report=await loadMoonshotCostIncidentAssessment(f.db,pending,new Date(pending.observedThrough));
    assert.ok(report);
    return {report,apply:()=>applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:pending.observedThrough,moonshotEvidence:report})};
  };
  const prepared=await score();
  assert.ok(prepared.report.products);
  f.beforeBatch(inference);
  assert.equal(await prepared.apply(),'stale');
  assert.deepEqual(f.incidents(),[]);
  assert.deepEqual(f.notices(),[]);
  const retry=await score();
  assert.equal(retry.report.products,null);
  assert.equal(await retry.apply(),'assessed');
  assert.deepEqual(f.incidents(),[]);
});

test('loss of the confirmed organization payer cannot authorize a product through an old wallet',async()=>{
  using f=fixture();
  f.select('local');
  f.baseline();
  const pending=await f.pending(0,{A:10});
  assert.ok(pending);
  f.sql.prepare('INSERT INTO moonshot_wallet_receipts VALUES (?,?,?,?,?,?)').run('local',0,payer,'CNY',pending.observedThrough,day(0));
  const report=await loadMoonshotCostIncidentAssessment(f.db,pending,new Date(pending.observedThrough));
  assert.ok(report?.products);
  f.beforeBatch(()=>f.sql.exec("DELETE FROM moonshot_forecast_payers WHERE connection_id='local'"));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:pending.observedThrough,moonshotEvidence:report}),'stale');
  const retry=await loadMoonshotCostIncidentAssessment(f.db,pending,new Date(pending.observedThrough));
  assert.ok(retry);
  assert.equal(retry.products,null);
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,retry.account,{assessedAt:pending.observedThrough,moonshotEvidence:retry}),'assessed');
  assert.deepEqual(f.incidents(),[]);
  assert.deepEqual(f.notices(),[]);
});

test('removing a conflicting sibling split before the account-only commit retries the same pending token',async()=>{
  using f=fixture();
  f.select('peer');
  f.bill(0,{B:10});
  f.select('local');
  f.baseline();
  const pending=await f.pending(0,{A:10});
  assert.ok(pending);
  const load=()=>loadMoonshotCostIncidentAssessment(f.db,pending,new Date(pending.observedThrough));
  const report=await load();
  assert.ok(report?.monitorProducts);
  assert.equal(report.products,null);
  f.beforeBatch(()=>f.sql.prepare("DELETE FROM connections WHERE id='peer'").run());
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:pending.observedThrough,moonshotEvidence:report}),'stale');
  assert.deepEqual(f.rows('SELECT pending_token FROM cost_anomaly_progress'),[{pending_token:pending.token}]);
  const retry=await load();
  assert.ok(retry?.products);
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,retry.account,{assessedAt:pending.observedThrough,moonshotEvidence:retry}),'assessed');
  assert.deepEqual(f.incidents(),[{metric:metric('A'),healthy:0,resolved:null}]);
  assert.deepEqual(f.notices(),[{channel:'slack',metric:metric('A')}]);
});

test('a consistently unavailable or malformed partition still permits the account to open once',async()=>{
  for(const malformed of [false,true]){
    using f=fixture();
    f.select('local');
    f.baseline();
    const pending=await f.pending(0,{A:25},malformed);
    assert.ok(pending);
    if (malformed) f.sql.prepare(`UPDATE moonshot_daily_product_receipts SET proof=json_set(proof,'$.products[0].label','wrong')
      WHERE reported_date=?`).run(day(0));
    const report=await loadMoonshotCostIncidentAssessment(f.db,pending,new Date(pending.observedThrough));
    assert.ok(report?.monitorProducts);
    assert.equal(report.products,null);
    assert.equal(await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:pending.observedThrough,moonshotEvidence:report}),'opened');
    assert.deepEqual(f.incidents(),[{metric:moonshotDailyCharge,healthy:0,resolved:null}]);
    assert.deepEqual(f.notices(),[{channel:'slack',metric:moonshotDailyCharge}]);
  }
});
