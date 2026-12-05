import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { aimlapiAnomalyEarliestDate, aimlapiCostAnomalyDate, loadAimlapiCostAnomalies } from '../src/lib/server/aimlapi-cost-anomalies.ts';

const now=new Date('2026-03-01T00:01:00.000Z');
const asOf=now.toISOString(),candidate='2026-02-28';
const payer='a'.repeat(64),otherPayer='b'.repeat(64);
const metric='aimlapi.daily_reported_model_cost';
const sourceRef='https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions';
const dateAt=(offset:number)=>new Date(Date.parse(candidate)+offset*86_400_000).toISOString().slice(0,10);
const midnight=(date:string)=>date+'T00:00:00.000Z';

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const dir=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,dir),'utf8'));
  sql.limits.exprDepth=100;
  const plans:string[][]=[];
  const db={prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({all:async()=>{
    plans.push(sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail)));
    return {results:sql.prepare(query).all(...args)};
  }})})} as unknown as D1Database;
  function wallet(id='one',key=payer) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at,collection_sources)
      VALUES (?,'aimlapi',?,'connected','2025-01-01',0,?,?) ON CONFLICT(id) DO NOTHING`).run(id,id,asOf,
      JSON.stringify([{id:'aimlapi-wallet',status:'available'},{id:'aimlapi-model-charges',status:'available'}]));
    sql.prepare(`INSERT OR REPLACE INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,posting_date)
      VALUES (?,0,?,?,?,?)`).run(id,key,asOf,asOf,candidate);
    sql.prepare(`INSERT OR REPLACE INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account','aimlapi.wallet_balance','balance','9','money','USD','api','actual','account','complete',?)`).run(id,asOf);
  }
  function day(offset:number,amount:string|null,id='one',key=payer,received=midnight(dateAt(offset+1)),
    models:readonly (readonly [string,string])[]|null=null) {
    const date=dateAt(offset);
    sql.prepare(`INSERT OR REPLACE INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount,model_charges)
      VALUES (?,0,?,?,?,?,?)`).run(id,key,date,received,amount,models===null ? null : JSON.stringify(models));
    if (amount===null) return;
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metric,key,date]),sourceRef,key,date,midnight(date),midnight(dateAt(offset+1)),amount,metric,received);
  }
  const read=(connectionId?:string,date?:string)=>loadAimlapiCostAnomalies(db,now,{connectionId,date});
  return {sql,plans,wallet,day,read,[Symbol.dispose]:()=>sql.close()};
}

test('AI/ML API limits UTC review dates to retained, closed days on leap and ordinary years',()=>{
  assert.equal(aimlapiAnomalyEarliestDate(now),'2026-01-31');
  assert.equal(aimlapiCostAnomalyDate(undefined,now),'2026-02-28');
  assert.equal(aimlapiCostAnomalyDate('2026-01-31',now),'2026-01-31');
  for (const value of ['2026-01-30','2026-02-29','2026-03-01','2026-02-2',null,''])
    assert.equal(aimlapiCostAnomalyDate(value,now),null);
  const leap=new Date('2024-03-01T00:00:00.000Z');
  assert.equal(aimlapiAnomalyEarliestDate(leap),'2024-02-01');
  assert.equal(aimlapiCostAnomalyDate(undefined,leap),'2024-02-29');
  assert.equal(aimlapiAnomalyEarliestDate(new Date('2027-01-01T00:00:00Z')),'2026-12-01');
});

test('uses the 28-day baseline across February, including exact zeros, and fetches thresholds in the same read',async()=>{
  using f=fixture(); f.wallet();
  for (const offset of [-28,-21,-16,-12,-8,-4]) f.day(offset,'0');
  f.day(0,'9007199254740993.000000000000000001', 'one',payer,asOf);
  assert.equal((await f.read()).series[0]?.assessment.reason,'insufficient_baseline');
  f.day(-1,'0');
  f.sql.exec("INSERT INTO cost_anomaly_thresholds VALUES ('USD','2',8750,'rev')");
  f.plans.length=0;
  const report=await f.read();
  assert.equal(f.plans.length,1);
  const plan=f.plans[0]!.join('\n');
  assert.match(plan,/SEARCH p USING PRIMARY KEY .*posting_date=/);
  assert.match(plan,/SEARCH m USING INDEX .*source_record_key=/);
  assert.match(plan,/aimlapi_model_cost_days_payer_day/);
  assert.match(plan,/aimlapi_wallet_forecast_charges_by_payer_day/);
  assert.deepEqual(report.connection,{id:'one',label:'one'});
  assert.equal(report.provider,'aimlapi'); assert.equal(report.sourceRef,sourceRef); assert.equal(report.date,candidate); assert.equal(report.state,'assessed');
  const series=report.series[0]!;
  assert.equal(series.receiptState,'comparable');assert.equal(series.observedAt,asOf);
  assert.equal(series.assessment.kind,'new_spend');assert.equal(series.assessment.delta,'9007199254740993.000000000000000001');
  assert.deepEqual(series.assessment.baseline,{start:'2026-01-31',end:'2026-02-28',usableDays:7});
  assert.deepEqual(series.assessment.thresholds,{minimumAbsoluteIncrease:'2',minimumRelativeIncreaseBps:8750});
  f.day(0,'0');
  assert.equal((await f.read()).series[0]?.assessment.kind,'normal');
  // An earlier closed day can use baseline receipts stored before the date picker range.
  for (let day=-35;day<-28;day++) f.day(day,'0');
  const first=(await f.read('one','2026-01-31')).series[0]!;
  assert.equal(first.receiptState,'comparable');
  assert.equal(first.assessment.baseline.usableDays,7);
});

test('distinguishes a one-day spike from a verified three-day sustained increase',async()=>{
  using f=fixture(); f.wallet();
  for (let offset=-9; offset<=-1; offset++) f.day(offset,'10');
  f.day(0,'15.000000000000000001');
  assert.equal((await f.read()).series[0]?.assessment.kind,'spike');
  f.day(-2,'11');f.day(-1,'12');
  const assessment=(await f.read()).series[0]!.assessment;
  assert.equal(assessment.kind,'sustained_increase');assert.equal(assessment.baseline.usableDays,7);
  assert.deepEqual(assessment.evidence.map(row=>row.amount),['11','12','15.000000000000000001']);
  f.day(-2,null);
  assert.equal((await f.read()).series[0]?.assessment.kind,'spike');
});

test('distinguishes absent selected evidence from unverified amounts, without disclosing their timestamps',async()=>{
  using f=fixture(); f.wallet();
  const series=async()=>(await f.read('one')).series[0]!;
  assert.equal((await series()).receiptState,'missing');
  f.day(0,'8');
  for (const mutation of [
    'UPDATE aimlapi_model_cost_days SET amount=NULL',
    'UPDATE aimlapi_model_cost_days SET generation=1',
    "UPDATE cost_records SET reported_cost='99'",
    "UPDATE cost_records SET scope='resource'",
    "UPDATE cost_records SET observed_at='2026-03-01T01:00:00.000Z'",
    'DELETE FROM aimlapi_model_cost_days',
    'DELETE FROM cost_records',
    'DELETE FROM aimlapi_wallet_forecast_receipts',
    "UPDATE connections SET status='pending'"
  ]) {
    f.sql.exec('SAVEPOINT change'); f.sql.exec(mutation);
    const item=await series();
    assert.equal(item.receiptState,'unverified',mutation);
    assert.equal(item.observedAt,null,mutation);
    assert.equal(item.assessment.observed,null,mutation);
    assert.equal(item.assessment.reason,'missing_candidate',mutation);
    f.sql.exec('ROLLBACK TO change; RELEASE change');
  }
  f.sql.exec("SAVEPOINT future; UPDATE aimlapi_model_cost_days SET observed_at='2026-03-01T01:00:00.000Z'; UPDATE cost_records SET observed_at='2026-03-01T01:00:00.000Z'");
  assert.equal((await series()).receiptState,'missing');
  f.sql.exec('ROLLBACK TO future; RELEASE future');
  f.wallet('peer');f.day(0,'14','peer',payer,asOf);
  assert.equal((await series()).receiptState,'unverified');
  f.day(0,'8','peer',payer,asOf);
  assert.equal((await series()).receiptState,'comparable');
  f.sql.exec("UPDATE cost_records SET reported_cost='14' WHERE connection_id='peer'");
  assert.equal((await series()).receiptState,'unverified');
  f.wallet('one',otherPayer);
  assert.equal((await series()).assessment.observed,null);
});

test('chooses one active connection, rejects invalid dates before querying, and cannot borrow another wallet’s amount',async()=>{
  using f=fixture();
  await assert.rejects(()=>f.read(undefined,'2026-03-01'),/invalid_date/);
  assert.equal(f.plans.length,0);
  assert.equal((await f.read()).state,'no_connection');
  f.wallet();f.wallet('peer');f.day(0,'12','peer');
  assert.equal((await f.read()).state,'ambiguous_scope');
  assert.equal((await f.read('one')).series[0]?.receiptState,'missing');
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='peer'");
  assert.equal((await f.read('peer')).state,'no_connection');
  assert.deepEqual((await f.read()).connection,{id:'one',label:'one'});
});

test('a closed UTC account review exposes named model anomalies from the same receipt read',async()=>{
  using f=fixture();
  f.wallet();
  for(let n=-8;n<=-1;n++) f.day(n,'12','one',payer,asOf,n===-8 ? null : [['model/vendor%2Fb','12']]);
  f.day(0,'12','one',payer,asOf,[['model/vendor%2Fa','10.000000000000000001'],['model/vendor%2Fb','1.999999999999999999']]);
  const report=await f.read('one');
  assert.equal(f.plans.length,1);
  const series=report.series[0]!;
  assert.equal(series.assessment.kind,'normal');
  const models=series.modelAnomalies;
  assert.equal(models?.state,'ready');
  assert.deepEqual(models.findings.map(({id,label,assessment})=>[id,label,assessment.kind,assessment.expected,assessment.delta,assessment.baseline.usableDays]),
    [['model/vendor%2Fa','vendor/a','new_spend','0','10.000000000000000001',7]]);

  f.wallet('peer');
  f.day(0,'12','peer',payer,asOf,[['model/vendor%2Fb','12']]);
  const disputed=(await f.read('one')).series[0]!;
  assert.equal(disputed.assessment.observed,'12');
  assert.deepEqual(disputed.modelAnomalies,{state:'unavailable'});
  f.sql.exec("UPDATE aimlapi_model_cost_days SET model_charges=NULL WHERE connection_id='peer'");
  assert.equal((await f.read('one')).series[0]!.modelAnomalies.state,'ready');
});

test('manual anomaly review bounds stored model entries and retains the account review',async()=>{
  using f=fixture();
  f.wallet();
  const models=Array.from({length:38},(_,i)=>['model/m'+String(i).padStart(2,'0'),'0'] as const);
  for(let n=-28;n<0;n++) f.day(n,'0','one',payer,asOf,models);
  f.day(0,'10','one',payer,asOf,[['model/m01','10']]);
  const [series]=(await f.read('one')).series;
  assert.ok(series);
  assert.equal(series.assessment.kind,'new_spend');
  assert.equal(series.assessment.baseline.usableDays,28);
  assert.deepEqual(series.modelAnomalies,{state:'too_many'});
  assert.equal(f.plans.length,1);

  f.day(0,'0','one',payer,asOf,[]);
  assert.deepEqual((await f.read('one')).series[0]!.modelAnomalies,
    {state:'ready',present:0,comparable:0,anomalous:0,findings:[]});
  f.day(0,'0','one',payer,asOf,null);
  assert.deepEqual((await f.read('one')).series[0]!.modelAnomalies,{state:'unavailable'});
});
