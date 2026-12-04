import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, CostRecord } from '../../../packages/plugin-sdk/src/index.ts';
import { openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from '../src/lib/server/collector.ts';
import { applyCostAnomalyAssessment, type CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { loadOpenAICostAnomalies } from '../src/lib/server/openai-cost-anomalies.ts';
import { loadOpenAICostIncidentAssessment, openAIAnomalyEligible, openAIAnomalyProof, openAIAnomalyProofCtes,
  openAICostAnomalyPendingWrites } from '../src/lib/server/openai-cost-anomaly-tracking.ts';

const date = '2026-12-02';
const at = '2026-12-04T00:00:00.000Z';
const now = new Date('2026-12-04T01:00:00.000Z');
const later = '2026-12-04T02:00:00.000Z';
const job:CollectionJob = {connectionId:'one',generation:1,leaseToken:'lease',observedAt:'2026-12-03T23:59:59.999Z'};
const metric = 'openai.daily_cost';
const page:CollectionPage = {observations:[],sources:[{id:'/v1/organization/costs',status:'available'}],
  completedDailyCostWindow:{start:'2026-11-02',end:'2026-12-03'}};
function record(day=date,amount='40.000000000000000001',currency='EUR',when=at):CostRecord {
  const start=day+'T00:00:00.000Z',end=new Date(Date.parse(day)+86_400_000).toISOString();
  return {connectionId:'one',metricId:metric,mappingVersion:'openai/1',sourceRef:openaiOrganizationCostRef,
    sourceType:'provider_api',scope:'account',grain:'daily',resourceId:null,completeness:'complete',reportedCost:amount,
    chargePeriodStart:start,chargePeriodEnd:end,observedAt:when,billingCurrency:currency,
    sourceRecordKey:JSON.stringify([metric,'account',currency,start,end]),sourceRevision:null,billingAccountKey:null,
    focusInputVersion:null,billingPeriodStart:null,billingPeriodEnd:null,billedCost:null,effectiveCost:null,listCost:null,
    contractedCost:null,estimatedCost:null,manualCost:null,serviceName:null};
}

function fixture(){
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  function prepare(query:string,args:SQLInputValue[]=[]){
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),run:()=>sql.prepare(query).run(...args),
      first:()=>sql.prepare(query).get(...args)??null,all:()=>({results:sql.prepare(query).all(...args)})};
  }
  let beforeBatch:(()=>void)|undefined;
  const db={prepare,batch(writes:ReturnType<typeof prepare>[]) {
    beforeBatch?.();
    sql.exec('BEGIN');
    try {
      const results=writes.map(write=>({meta:write.run()}));
      sql.exec('COMMIT');
      return results;
    } catch(error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,lease_token)
    VALUES ('one','openai','One','connected',1,'2026-01-01',0,'lease'),('other','openai','Other','connected',1,'2026-01-01',0,'')`);
  const select=()=>sql.exec("UPDATE cost_anomaly_notification_settings SET openai_connection_id='one'");
  const seed=(...records:CostRecord[])=>{for(const stmt of costRecordWrites(db,job,records)) stmt.run();};
  const enqueue=(records=[record()],p=page,identity=job,receipt=at)=>{
    for(const stmt of openAICostAnomalyPendingWrites(db,identity,p,records,receipt)) stmt.run();
  };
  const token=()=>sql.prepare(`SELECT p.pending_token AS token FROM cost_anomaly_progress p JOIN connections c
    ON p.connection_id=c.id WHERE ${openAIAnomalyEligible}`).get()?.token as string|undefined;
  const marker=():CostAnomalyPending=>({connectionId:'one',provider:'openai',metricId:metric,date,currency:'EUR',
    generation:1,observedThrough:at,billingAccountKey:null,sourceRecordKey:record().sourceRecordKey,
    reportedCost:record().reportedCost,token:token()!});
  const proofMatches=(proof:string)=>Boolean(sql.prepare(`WITH ${openAIAnomalyProofCtes} SELECT 1
    FROM cost_anomaly_progress p WHERE ${openAIAnomalyProof}`).get('one',metric,'EUR',date,1,token()??'',now.toISOString(),
      at,null,record().sourceRecordKey,record().reportedCost,'1',5000,proof));
  return {sql,db,seed,enqueue,select,token,marker,proofMatches,atCommit:(fn:()=>void)=>{beforeBatch=fn;},[Symbol.dispose]:()=>sql.close()};
}

test('only a selected routine Costs receipt can queue its unique mature account amount',()=>{
  using f=fixture();
  f.seed(record());
  f.enqueue();
  f.select();
  f.enqueue([record()],page,{...job,historyDate:date});
  f.enqueue([record()],page,{...job,leaseToken:'stale'});
  f.enqueue([record()],page,{...job,generation:2});
  f.enqueue([record()],{...page,sources:[{id:'/v1/organization/costs',status:'unavailable'}]});
  f.enqueue([record()],{...page,completedDailyCostWindow:{start:'2026-12-03',end:'2026-12-04'}});
  f.enqueue([record()],page,job,job.observedAt);
  f.enqueue([record(),record(date,'0','USD')]);
  for(const patch of [{reportedCost:'0'},{billedCost:'123'},{billingAccountKey:'payer'},{sourceRecordKey:'unknown'}]){
    f.enqueue([{...record(),...patch}]);
  }
  assert.equal(f.token(),undefined);
  f.enqueue([record()],{...page,error:'invalid_response',sources:[...page.sources!,{id:'usage',status:'unavailable'}]});
  const token=f.token();
  assert.ok(token);
  f.enqueue();
  assert.equal(f.token(),token);
  f.seed(record(date,'0','EUR',later));
  assert.equal(f.token(),undefined);
  f.enqueue([record(date,'0','EUR',later)],page,job,later);
  assert.ok(f.token());
  assert.notEqual(f.token(),token);
  f.seed(record(date,'0','USD',later));
  assert.equal(f.token(),undefined);
  f.enqueue([record(date,'0','USD',later)],page,job,later);
  assert.equal(f.token(),undefined);
  f.seed(record(date,'-2','USD','2026-12-04T03:00:00.000Z'));
  f.enqueue([record(date,'-2','USD','2026-12-04T03:00:00.000Z')],page,job,'2026-12-04T03:00:00.000Z');
  assert.equal(f.token(),undefined);
});

test('assessment matches manual native-currency readings and transaction proof checks changes throughout the window',async()=>{
  using f=fixture();
  f.select();
  for(const day of ['24','25','26','27','28','29','30']) f.seed(record('2026-11-'+day,'0'));
  f.seed(record('2026-12-01','-1'),record('2026-11-20','12','USD'),record());
  f.enqueue();
  const pending=f.marker();
  const assess=()=>loadOpenAICostIncidentAssessment(f.db,pending,now);
  const result=await assess();
  assert.equal(result?.account.kind,'new_spend');
  assert.equal(result.account.baseline.usableDays,7);
  assert.equal(result.previousComparableAmount,null);
  const manual=await loadOpenAICostAnomalies(f.db,now,{connectionId:'one'});
  assert.deepEqual(result.account,manual.series.find(r=>r.assessment.currency==='EUR')?.assessment);
  assert.equal(f.proofMatches(result.proof),true);
  for(const wrong of [{token:'stale'},{billingAccountKey:'guessed'},{connectionId:'other'},{sourceRecordKey:'bad'},
    {reportedCost:'44'},{currency:'USD'},{generation:2}]) {
    assert.equal(await loadOpenAICostIncidentAssessment(f.db,{...pending,...wrong},now),null);
  }
  assert.equal(await loadOpenAICostIncidentAssessment(f.db,pending,new Date('2026-12-05T00:00:00.000Z')),null);
  const edit=(mutate:()=>void)=>{
    f.sql.exec('SAVEPOINT mutation');
    mutate();
    assert.equal(f.proofMatches(result.proof),false);
    f.sql.exec('ROLLBACK TO mutation; RELEASE mutation');
  };
  edit(()=>f.seed(record('2026-11-15','8','EUR',later)));
  edit(()=>f.seed(record('2026-11-28','-3','EUR',later)));
  edit(()=>f.seed(record('2026-11-28','13','USD',at)));
  edit(()=>f.sql.prepare("INSERT INTO openai_daily_cost_absences VALUES ('one',?,?)").run('2026-11-24',later));
  edit(()=>f.sql.prepare("INSERT INTO openai_daily_cost_absences VALUES ('one',?,?)").run(date,at));
  edit(()=>f.sql.exec("UPDATE cost_records SET billed_cost='1' WHERE reported_cost='0'"));
  edit(()=>f.seed(record(date,'42','USD',later)));
  f.seed(record('2026-11-28','-3','EUR',later));
  assert.equal(f.proofMatches(result.proof),false);
  assert.equal(await assess(),null);
});

test('a completed assessment fences later replacements in a different currency on the same UTC date',async()=>{
  using f=fixture();
  f.select();
  for(const day of ['24','25','26','27','28','29','30']) f.seed(record('2026-11-'+day,record().reportedCost!));
  f.seed(record());
  f.enqueue();
  const pending=f.marker();
  const result=await loadOpenAICostIncidentAssessment(f.db,pending,now);
  assert.equal(result?.account.kind,'normal');
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,result.account,{assessedAt:now.toISOString(),openAIEvidence:result}),'assessed');
  const usd=record(date,'100','USD',later);
  f.seed(usd);
  f.enqueue([usd],page,job,later);
  assert.equal(f.sql.prepare("SELECT 1 FROM cost_anomaly_progress WHERE currency='USD'").get(),undefined);
});

test('a baseline correction between the state read and incident write prevents every durable transition',async()=>{
  using f=fixture();
  f.select();
  for(const day of ['24','25','26','27','28','29','30']) f.seed(record('2026-11-'+day,'0'));
  f.seed(record());
  f.enqueue();
  const pending=f.marker();
  const result=await loadOpenAICostIncidentAssessment(f.db,pending,now);
  assert.equal(result?.account.kind,'new_spend');
  f.atCommit(()=>f.seed(record('2026-11-28','3','EUR',later)));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,result.account,{assessedAt:now.toISOString(),openAIEvidence:result}),'stale');
  assert.equal(f.sql.prepare('SELECT 1 FROM cost_anomaly_incidents').get(),undefined);
  assert.equal(f.sql.prepare('SELECT last_assessed_day AS day FROM cost_anomaly_progress').get()?.day,null);
  assert.equal(f.token(),pending.token);
});

test('the proof uses the same 512-row input limit and historical receipt eligibility as manual review',async()=>{
  using f=fixture();
  f.select();
  for(const day of ['24','25','26','27','28','29']) f.seed(record('2026-11-'+day,'0'));
  f.seed({...record('2026-11-30','0'),sourceRecordKey:'saved-receipt-'.repeat(50)},record());
  f.enqueue();
  const pending=f.marker();
  const superseded=Array.from({length:504},(_,i)=>({...record(date,'999','USD','2026-12-03T12:00:00.000Z'),
    sourceRecordKey:'older-revision-'+i}));
  f.seed(...superseded);
  const assess=()=>loadOpenAICostIncidentAssessment(f.db,pending,now);
  const manual=()=>loadOpenAICostAnomalies(f.db,now,{connectionId:'one'});
  const result=await assess();
  assert.equal((await manual()).series.find(s=>s.assessment.currency==='EUR')?.assessment.kind,'new_spend');
  assert.equal(result?.account.kind,'new_spend');
  assert.equal(f.proofMatches(result.proof),true);
  f.seed({...superseded[0]!,sourceRecordKey:'one-more'});
  assert.equal((await manual()).state,'too_many');
  assert.equal(await assess(),null);
  assert.equal(f.proofMatches(result.proof),false);
});
