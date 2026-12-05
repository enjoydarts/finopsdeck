import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { aimlapiAnomalyEligible, aimlapiAnomalyProof, aimlapiAnomalyProofCtes, aimlapiCostAnomalyPendingWrites,
  discardAimlapiCostAnomalyPending, loadAimlapiCostIncidentAssessment, loadAimlapiOpeningEvidence } from '../src/lib/server/aimlapi-cost-anomaly-tracking.ts';
import { applyCostAnomalyAssessment, recoverAimlapiModelIncidents, type CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';
import type { CollectionPage, CostRecord } from '../../../packages/plugin-sdk/src/index.ts';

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
  let databaseClock=asOf;
  let afterModelClaim:(()=>void)|undefined;
  let beforeBatch:(()=>void)|undefined;
  const db={prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>{
    const statement=()=>sql.prepare(query.replaceAll("date('now','-1 day')",`date('${databaseClock}','-1 day')`));
    return {first:async()=>statement().get(...args)??null,
      all:async()=>({results:statement().all(...args)}),
      run:async()=>{
        const {changes}=statement().run(...args);
        if (changes && query.includes('INSERT INTO aimlapi_model_anomaly_assessed_days')) afterModelClaim?.();
        return {meta:{changes}};
      }};
  }}),batch:async (writes:D1PreparedStatement[])=>{
    const hook=beforeBatch;
    beforeBatch=undefined;
    hook?.();
    sql.exec('BEGIN');
    try {
      const results=[];
      for (const write of writes) results.push(await write.run());
      sql.exec('COMMIT');
      return results;
    } catch (error) { sql.exec('ROLLBACK'); throw error; }
  }} as unknown as D1Database;
  function wallet(id='one',key=payer) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at,collection_sources)
      VALUES (?,'aimlapi',?,'connected','2025-01-01',0,?,?) ON CONFLICT(id) DO NOTHING`).run(id,id,asOf,
      JSON.stringify([{id:'aimlapi-wallet',status:'available'},{id:'aimlapi-model-charges',status:'available'}]));
    sql.prepare(`INSERT OR REPLACE INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,posting_date)
      VALUES (?,0,?,?,?,?)`).run(id,key,asOf,asOf,candidate);
    sql.prepare(`INSERT OR REPLACE INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account','aimlapi.wallet_balance','balance','9','money','USD','api','actual','account','complete',?)`).run(id,asOf);
  }
  function day(offset:number,amount:string|null,id='one',key=payer,received=midnight(dateAt(offset+1))) {
    const date=dateAt(offset);
    sql.prepare(`INSERT OR REPLACE INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount)
      VALUES (?,0,?,?,?,?)`).run(id,key,date,received,amount);
    if (amount===null) return;
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metric,key,date]),sourceRef,key,date,midnight(date),midnight(dateAt(offset+1)),amount,metric,received);
  }
  function marker(amount:string) {
    const stamp=midnight(dateAt(1));
    const sourceRecordKey=JSON.stringify([metric,payer,candidate]);
    sql.prepare('UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id=? WHERE id=1').run('one');
    sql.prepare('UPDATE aimlapi_wallet_forecast_receipts SET debit_observed_at=? WHERE connection_id=?').run(stamp,'one');
    sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost) VALUES ('one',?,'USD',?,0,'receipt',?,?,?,?)`)
      .run(metric,candidate,stamp,payer,sourceRecordKey,amount);
    const pending:CostAnomalyPending={provider:'aimlapi',connectionId:'one',metricId:metric,currency:'USD',date:candidate,generation:0,
      token:'receipt',observedThrough:stamp,billingAccountKey:payer,sourceRecordKey,reportedCost:amount};
    return pending;
  }
  return {sql,db,wallet,day,marker,setDatabaseClock(value:string) {databaseClock=value;},
    onModelClaim(callback:()=>void) {afterModelClaim=callback;},onBatchStart(callback:()=>void) {beforeBatch=callback;},
    [Symbol.dispose]:()=>sql.close()};
}

test('checks exact training values and receipt times atomically, preserves amounts across a receipt refresh',async()=>{
  using f=fixture(); f.wallet();
  for(let d=-7;d<0;d++) f.day(d,'0');
  const value='9007199254740993.000000000000000001';
  f.day(0,value);
  const p=f.marker(value);
  const assessment=await loadAimlapiCostIncidentAssessment(f.db,p,now);
  assert.equal(assessment?.account?.kind,'new_spend');
  assert.equal(assessment?.account?.observed,value);
  assert.equal(assessment?.previousComparableAmount,'0');
  const proof=JSON.parse(assessment!.proof);
  const opening=await loadAimlapiOpeningEvidence(f.db,'one',candidate,now);
  assert.equal(opening?.proof,assessment?.proof);
  const guard=f.sql.prepare(`WITH ${aimlapiAnomalyProofCtes}
    SELECT 1 FROM cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id
    WHERE ${aimlapiAnomalyEligible} AND ${aimlapiAnomalyProof}`);
  function matches() {return !!guard.get('one',null,null,null,null,null,asOf,null,null,null,null,null,null,assessment!.proof);}
  assert.ok(matches());
  f.day(-3,'0','one',payer,asOf);
  assert.equal(matches(),false);
  const fresh=JSON.parse((await loadAimlapiOpeningEvidence(f.db,'one',candidate,now))!.proof);
  assert.equal(fresh.semantic,proof.semantic);
  assert.notEqual(fresh.signature,proof.signature);
  f.wallet('peer');f.day(-2,null,'peer',payer,'2026-03-01T00:02:00.000Z');
  const revised=await loadAimlapiCostIncidentAssessment(f.db,p,now);
  assert.equal(revised?.account,null);
  assert.notEqual(JSON.parse(revised!.proof).semantic,proof.semantic);
  f.day(-2,'0','peer',payer,'2026-03-01T00:03:00.000Z');
  await discardAimlapiCostAnomalyPending(f.db,p,revised!.proof);
  assert.equal(f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token,'receipt');
  f.day(-2,null,'peer',payer,asOf);
  const disputed=await loadAimlapiCostIncidentAssessment(f.db,p,now);
  await discardAimlapiCostAnomalyPending(f.db,p,disputed!.proof);
  assert.equal(f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token,null);
});

test('waits for published account snapshot, disallows stale, unselected, and already consumed payer days',async()=>{
  using f=fixture();f.wallet();f.day(0,'0');const p=f.marker('0');
  const read=()=>loadAimlapiCostIncidentAssessment(f.db,p,now);
  assert.ok(await read());
  for(const change of [
    "UPDATE connections SET status='pending'",
    "UPDATE connections SET status='partial',last_attempt_at=1900000000000",
    "UPDATE connections SET last_collected_at='2026-03-01T00:00:00.000Z'",
    "UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id=NULL",
    "UPDATE aimlapi_wallet_forecast_receipts SET billing_account_key='"+otherPayer+"'",
    "UPDATE connections SET generation=1",
    "INSERT INTO aimlapi_cost_anomaly_assessed_days VALUES ('"+payer+"','"+candidate+"')"
  ]) {
    f.sql.exec('SAVEPOINT change');f.sql.exec(change);assert.equal(await read(),null,change); f.sql.exec('ROLLBACK TO change; RELEASE change');
  }
  assert.equal(await loadAimlapiCostIncidentAssessment(f.db,p,new Date('2026-03-02T00:00:00.000Z')),null);
});

test('a newly saved baseline receipt prevents clearing a negative read even when its observation follows the scheduler clock', async()=>{
  using f=fixture();f.wallet();f.day(0,'5');const p=f.marker('5');
  for (let i=-6;i<0;i++) f.day(i,'0');
  const unready=await loadAimlapiCostIncidentAssessment(f.db,p,now);
  assert.equal(unready?.account,null);
  f.day(-7,'0','one',payer,'2026-03-01T00:02:30.000Z');
  await discardAimlapiCostAnomalyPending(f.db,p,unready!.proof);
  assert.equal(f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token,'receipt');
});

test('only a selected ordinary wallet page can mark its committed zero; later management pages wait for publication',async()=>{
  using f=fixture();f.wallet();f.day(0,'0');const p=f.marker('0');
  f.sql.exec("DELETE FROM cost_anomaly_progress; UPDATE connections SET lease_token='run',status='pending'");
  const page:CollectionPage={observations:[],nextCursor:'management',sources:[{id:'aimlapi-model-charges',status:'available'},
    {id:'aimlapi-wallet',status:'available'},{id:'management',status:'unavailable',error:'rate_limited'}],
    aimlapiModelCostDay:{billingAccountId:'42',postingDate:candidate,observedAt:p.observedThrough,status:'complete'},
    aimlapiWalletEvidence:{billingAccountId:'42',postingDate:candidate,observedAt:asOf,debitObservedAt:p.observedThrough}};
  const record:CostRecord={connectionId:'one',sourceRecordKey:p.sourceRecordKey!,sourceRevision:null,mappingVersion:'aimlapi/2',focusInputVersion:null,
    sourceType:'provider_api',sourceRef,billingAccountKey:payer,billingCurrency:'USD',billingPeriodStart:null,billingPeriodEnd:null,
    chargePeriodStart:midnight(candidate),chargePeriodEnd:midnight(dateAt(1)),reportedDate:candidate,reportedCost:'0',estimatedCost:null,
    manualCost:null,billedCost:null,listCost:null,contractedCost:null,effectiveCost:null,serviceName:null,resourceId:null,metricId:metric,grain:'daily',
    scope:'account',completeness:'complete',observedAt:p.observedThrough};
  const job={connectionId:'one',generation:0,leaseToken:'run',observedAt:asOf};
  const write=()=>aimlapiCostAnomalyPendingWrites(f.db,job,page,[record])[0]!.run();
  assert.deepEqual(aimlapiCostAnomalyPendingWrites(f.db,{...job,historyDate:candidate},page,[record]),[]);
  assert.deepEqual(aimlapiCostAnomalyPendingWrites(f.db,job,{...page,aimlapiModelCostDay:undefined},[record]),[]);
  assert.deepEqual(aimlapiCostAnomalyPendingWrites(f.db,{...job,observedAt:'2026-03-02T00:00:00.000Z'},page,[record]),[]);
  for (const mutation of [
    "UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id=NULL",
    "UPDATE connections SET collection_cursor='continuation'",
    "UPDATE connections SET generation=1",
    "UPDATE connections SET lease_token='different'",
    "UPDATE cost_records SET billed_cost='7'",
    "UPDATE aimlapi_wallet_forecast_receipts SET debit_observed_at=NULL",
    "UPDATE aimlapi_model_cost_days SET amount=NULL"
  ]) {
    f.sql.exec('SAVEPOINT changed');f.sql.exec(mutation);await write();
    assert.equal(f.sql.prepare('SELECT count(*) n FROM cost_anomaly_progress').get()?.n,0,mutation);
    f.sql.exec('ROLLBACK TO changed; RELEASE changed');
  }
  await write();
  const row=f.sql.prepare('SELECT pending_token,pending_at FROM cost_anomaly_progress').get();
  assert.equal(row?.pending_at,p.observedThrough);
  const latest={...p,token:String(row?.pending_token)};
  assert.equal(await loadAimlapiCostIncidentAssessment(f.db,latest,now),null);
  f.sql.exec("UPDATE connections SET status='partial',lease_token=NULL,last_attempt_at=1772323200000");
  assert.ok(await loadAimlapiCostIncidentAssessment(f.db,latest,now));
});

test('a split-only correction leaves a model-ready pending day retryable and a fresh flat-account evaluation opens one episode',async()=>{
  using f=fixture();f.wallet();
  const setModels=(offset:number,values:[string,string][])=>f.sql.prepare(
    'UPDATE aimlapi_model_cost_days SET model_charges=? WHERE connection_id=? AND posting_date=?')
    .run(JSON.stringify(values),'one',dateAt(offset));
  for(let day=-7;day<0;day++) {
    f.day(day,'10');
    setModels(day,[['model/a','1'],['model/b','9']]);
  }
  f.day(0,'10');const pending=f.marker('10');
  setModels(0,[['model/a','8'],['model/b','2']]);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id='one'");
  const read=async()=>{
    const report=await loadAimlapiCostIncidentAssessment(f.db,pending,now);
    assert.ok(report?.account && report.models);
    return report;
  };
  const apply=async (report:Awaited<ReturnType<typeof read>>)=>applyCostAnomalyAssessment(f.db,pending,report.account!,{assessedAt:asOf,aimlapiEvidence:report});
  const original=await read();
  assert.equal(original.account?.kind,'normal');
  setModels(0,[['model/a','7'],['model/b','3']]);
  assert.equal(await apply(original),'stale');
  for (const table of ['cost_anomaly_incidents','aimlapi_cost_anomaly_assessed_days','aimlapi_model_anomaly_assessed_days'])
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM '+table).get()?.n,0);
  assert.equal(f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token,'receipt');
  const corrected=await read();
  const midnightAfter='2026-03-02T00:00:00.000Z';
  f.setDatabaseClock(midnightAfter);
  assert.equal(await apply(corrected),'stale');
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM aimlapi_model_anomaly_assessed_days').get()?.n,0);
  f.setDatabaseClock(asOf);
  f.onModelClaim(()=>f.setDatabaseClock(midnightAfter));
  assert.equal(await apply(corrected),'assessed','an accepted claim and its incident writes must commit together across rollover');
  const incidents=f.sql.prepare(`SELECT metric_id,resource_id,resource_label,scope_kind,opening_assessment->>'$.delta' AS delta
    FROM account_cost_anomaly_incident_items`).all().map(row=>({...row}));
  assert.deepEqual(incidents,[{metric_id:metric,resource_id:'model/a',resource_label:'a',scope_kind:'resource',delta:'6'}]);
  assert.equal(f.sql.prepare('SELECT last_assessed_day FROM aimlapi_model_anomaly_assessed_days').get()?.last_assessed_day,candidate);
  assert.equal(await loadAimlapiCostIncidentAssessment(f.db,pending,now),null);
});

test('model recovery can finish on exact zero with too little account history, and never treats unattributed spend as zero', async()=>{
  for (const amount of ['0','3']) {
    using f=fixture();
    f.wallet();
    f.day(-1,'0');
    f.day(0,amount);
    f.sql.exec("UPDATE aimlapi_model_cost_days SET model_charges='[]'");
    const pending=f.marker(amount);
    f.sql.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id='one'");
    const resource='model/ended';
    const day=dateAt(-2);
    f.sql.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
      opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,billing_account_key,
      aimlapi_model_id,aimlapi_model_label,aimlapi_model_last_day,aimlapi_model_last_receipt_at,
      aimlapi_model_last_connection_id,aimlapi_model_generation,aimlapi_model_opening_evidence)
      VALUES ('prior','one',?,'USD',?,?,?,'0',?,1,?,?,'ended',?,?,'one',0,?)`)
      .run(metric+'/'+payer+'/'+resource,day,midnight(dateAt(-1)),JSON.stringify({kind:'new_spend',observed:'5',expected:'0'}),day,
        payer,resource,dateAt(-1),midnight(dateAt(0)),JSON.stringify([payer,0,resource,[[day,'5']]]));
    const report=await loadAimlapiCostIncidentAssessment(f.db,pending,now);
    assert.equal(report?.account,null);
    assert.ok(report?.models);
    assert.equal(await recoverAimlapiModelIncidents(f.db,pending,report,asOf),true);
    assert.deepEqual({...f.sql.prepare(`SELECT healthy_days,resolved_day FROM cost_anomaly_incidents WHERE id='prior'`).get()},
      {healthy_days:amount==='0'?2:1,resolved_day:amount==='0'?candidate:null});
    assert.equal(f.sql.prepare('SELECT last_assessed_day FROM aimlapi_model_anomaly_assessed_days').get()?.last_assessed_day,candidate);
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM aimlapi_cost_anomaly_assessed_days').get()?.n,0);
    assert.equal(f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token,null);
  }
});

test('a closed payer day queues the account opening or the largest model increase once per channel',async()=>{
  for (const total of ['30','20']) {
    using f=fixture();
    f.wallet();
    const amounts=(offset:number,value:string,a:string,b:string,c:string)=>{
      f.day(offset,value);
      f.sql.prepare(`UPDATE aimlapi_model_cost_days SET model_charges=? WHERE connection_id='one' AND posting_date=?`)
        .run(JSON.stringify([['model/a',a],['model/b',b],['model/c',c]]),dateAt(offset));
    };
    for(let day=-7;day<0;day++) amounts(day,'20','1','1','18');
    amounts(0,total,'5','8',total==='30'?'17':'7');
    const pending=f.marker(total);
    f.sql.exec(`INSERT INTO admin VALUES (1,'hash','https://fixture.example','en','UTC','USD','2026-03-01');
      INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','rev','fixture',1),('discord','rev','fixture',1);
      UPDATE cost_anomaly_notification_settings SET enabled=1,aimlapi_model_connection_id='one';`);
    const report=await loadAimlapiCostIncidentAssessment(f.db,pending,now);
    assert.ok(report?.account && report.models);
    assert.equal(await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:asOf,aimlapiEvidence:report}),
      total==='30'?'opened':'assessed');
    const modelIds=f.sql.prepare(`SELECT aimlapi_model_id FROM cost_anomaly_incidents WHERE aimlapi_model_id IS NOT NULL ORDER BY aimlapi_model_id`)
      .all().map(row=>row.aimlapi_model_id);
    assert.deepEqual(modelIds,['model/a','model/b']);
    const queued=f.sql.prepare(`SELECT o.channel,i.aimlapi_model_id FROM notification_outbox o
      JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id ORDER BY o.channel`).all().map(row=>[row.channel,row.aimlapi_model_id]);
    const representative=total==='30'?null:'model/b';
    assert.deepEqual(queued,[['discord',representative],['slack',representative]]);
  }
});

test('scheduled model assessment honors the 32-model candidate bound and still assesses the account',async()=>{
  for (const count of [32,33]) {
    using f=fixture();
    f.wallet();
    for(let day=-7;day<0;day++) f.day(day,'0');
    f.day(0,String(count*5));
    f.sql.exec("UPDATE aimlapi_model_cost_days SET model_charges='[]'");
    f.sql.prepare('UPDATE aimlapi_model_cost_days SET model_charges=? WHERE posting_date=?')
      .run(JSON.stringify(Array.from({length:count},(_,index)=>['model/item'+index.toString().padStart(2,'0'),'5'])),candidate);
    const pending=f.marker(String(count*5));
    f.sql.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id='one'");
    const report=await loadAimlapiCostIncidentAssessment(f.db,pending,now);
    assert.ok(report?.account);
    assert.equal(Boolean(report.models),count===32);
    assert.equal(await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:asOf,aimlapiEvidence:report}),'opened');
    assert.equal(f.sql.prepare('SELECT last_assessed_day FROM aimlapi_cost_anomaly_assessed_days').get()?.last_assessed_day,candidate);
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM aimlapi_model_anomaly_assessed_days').get()?.n,count===32?1:0);
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM cost_anomaly_incidents WHERE aimlapi_model_id IS NOT NULL').get()?.n,count===32?32:0);
  }
});

test('deleting the earlier account credential cannot consume or notify the live model day before an account retry',async()=>{
  using f=fixture();
  f.wallet();
  for(let day=-7;day<0;day++) f.day(day,'2');
  f.day(0,'15');
  f.sql.exec(`UPDATE aimlapi_model_cost_days SET model_charges='[["model/a","2"]]';
    UPDATE aimlapi_model_cost_days SET model_charges='[["model/a","15"]]' WHERE posting_date='${candidate}';`);
  const pending=f.marker('15');
  f.sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('peer','aimlapi','peer','connected','2025-01-01',0);
    INSERT INTO admin VALUES (1,'fixture-hash','https://fixture.example','en','UTC','USD','2026-03-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','rev','fixture',1);
    UPDATE cost_anomaly_notification_settings SET enabled=1,aimlapi_model_connection_id='one';`);
  f.sql.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
    recovery_threshold,last_anomaly_day,billing_account_key) VALUES ('earlier','peer',?,'USD',?,?,'{"kind":"spike","expected":"2","observed":"15"}','2',?,?)`)
    .run(metric,dateAt(-1),midnight(candidate),dateAt(-1),payer);
  const read=async()=>{
    const report=await loadAimlapiCostIncidentAssessment(f.db,pending,now);
    assert.ok(report?.account && report.models);
    return report;
  };
  const apply=async(report:Awaited<ReturnType<typeof read>>)=>applyCostAnomalyAssessment(f.db,pending,report.account!,
    {assessedAt:asOf,aimlapiEvidence:report});
  const first=await read();
  f.onBatchStart(()=>f.sql.exec("DELETE FROM connections WHERE id='peer'"));
  assert.equal(await apply(first),'stale');
  for (const table of ['cost_anomaly_incidents','aimlapi_cost_anomaly_assessed_days','aimlapi_model_anomaly_assessed_days','notification_outbox'])
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM '+table).get()?.n,0,table);
  assert.equal(f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token,pending.token);
  assert.equal(await apply(await read()),'opened');
  const incidents=f.sql.prepare('SELECT aimlapi_model_id FROM cost_anomaly_incidents ORDER BY aimlapi_model_id').all();
  assert.deepEqual(incidents.map(i=>i.aimlapi_model_id),[null,'model/a']);
  const sent=f.sql.prepare(`SELECT i.metric_id,o.channel FROM notification_outbox o
    JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id`).all();
  assert.deepEqual(sent.map(i=>({...i})),[{metric_id:metric,channel:'slack'}]);
});
