import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { constants, DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import type { CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';
import { openRouterActivityMetric as metric, openRouterActivitySourceRef } from '../src/lib/server/openrouter-activity-evidence.ts';
import { openRouterAnomalyEligible, openRouterAnomalyProof, openRouterCostAnomalyPendingWrites } from '../src/lib/server/openrouter-cost-anomaly-tracking.ts';
import { loadOpenRouterCostIncidentAssessment } from '../src/lib/server/openrouter-cost-anomalies.ts';

const date = '2026-12-02';
const at = '2026-12-03T09:00:00.000Z';
const later = '2026-12-03T10:00:00.000Z';
const job = {connectionId:'one',generation:1,leaseToken:'lease',observedAt:at};
const start = (day:string) => day + 'T00:00:00.000Z';
const end = (day:string) => new Date(Date.parse(day)+86_400_000).toISOString();
const key = (day:string) => JSON.stringify([metric,'account','USD',start(day),end(day)]);
const point:ProviderObservation = {kind:'cost',unit:'money',resourceId:'account',metricId:metric,currency:'USD',value:'42',
  observedAt:at,periodStart:start(date),periodEnd:end(date),source:'api',quality:'actual',coverage:'account',completeness:'complete'};
const page:CollectionPage = {openRouterActivityDate:date,observations:[point],
  sources:[{id:'credits',status:'available'},{id:'activity',status:'available'}]};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const f of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f,migrations),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),
      all:()=>({results:sql.prepare(query).all(...args)}),run:()=>sql.prepare(query).run(...args)};
  }
  const db = {prepare} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,lease_token)
    VALUES ('one','openrouter','One','connected',1,'2026-01-01',0,'lease'),
      ('other','openrouter','Other','connected',1,'2026-01-01',0,'another')`);
  const select = () => sql.exec("UPDATE cost_anomaly_notification_settings SET openrouter_connection_id='one'");
  const receipt = (day:string,amount:string|null,when=at) => sql.prepare(
    "INSERT OR REPLACE INTO openrouter_activity_receipts(connection_id,charge_date,credit_amount,observed_at) VALUES ('one',?,?,?)")
    .run(day,amount,when);
  const ledger = (day:string,amount:string,when=at) => sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,
    source_record_key,mapping_version,source_type,source_ref,billing_currency,metric_id,scope,grain,completeness,
    reported_cost,charge_period_start,charge_period_end,observed_at) VALUES ('one',?,'openrouter/2','provider_api',?,
    'USD',?,'account','daily','complete',?,?,?,?)`).run(key(day),openRouterActivitySourceRef,metric,amount,start(day),end(day),when);
  const save = (day:string,amount:string,when=at) => {receipt(day,amount,when);ledger(day,amount,when);};
  const enqueue = async (input:CollectionPage=page,identity:typeof job & {historyDate?:string}=job) => {
    for (const write of openRouterCostAnomalyPendingWrites(db,identity,input)) await write.run();
  };
  const marker = ():CostAnomalyPending => ({provider:'openrouter',metricId:metric,currency:'USD',date,reportedCost:'42',
    connectionId:'one',generation:1,token:'token',observedThrough:at,billingAccountKey:null,sourceRecordKey:key(date)});
  const eligible = () => sql.prepare(`SELECT p.pending_token AS token FROM cost_anomaly_progress p JOIN connections c
    ON c.id=p.connection_id WHERE ${openRouterAnomalyEligible}`).get()?.token;
  const matches = (proof:string) => Boolean(sql.prepare(`SELECT 1 FROM cost_anomaly_progress p WHERE ${openRouterAnomalyProof}`)
    .get(...Array<null>(13).fill(null),proof));
  return {sql,db,save,ledger,receipt,select,enqueue,marker,eligible,matches,[Symbol.dispose]:()=>sql.close()};
}

test('only the selected routine lease can queue a matching closed-day USD receipt and ledger',async()=>{
  using f=fixture();
  f.save(date,'42');
  await f.enqueue();
  f.select();
  const empty=()=>assert.equal(f.sql.prepare('SELECT 1 FROM cost_anomaly_progress').get(),undefined);
  empty();
  await f.enqueue(page,{...job,generation:0});
  await f.enqueue(page,{...job,leaseToken:'expired'});
  await f.enqueue(page,{...job,historyDate:date});
  await f.enqueue({...page,error:'invalid_response'});
  await f.enqueue({...page,openRouterActivityDate:'2026-12-01'});
  await f.enqueue({...page,observations:[]});
  await f.enqueue({...page,observations:[{...point,completeness:'partial'}]});
  await f.enqueue({...page,observations:[{...point,value:'-1'}]});
  await f.enqueue({...page,sources:[{id:'activity',status:'available'}]});
  await f.enqueue({...page,sources:[{id:'credits',status:'available'},{id:'activity',status:'no_data'}]});
  empty();
  f.ledger(date,'41');
  await f.enqueue(); empty();
  f.save(date,'41');
  await f.enqueue(); empty();
  f.receipt(date,'42');
  f.ledger(date,'42');
  f.sql.exec("UPDATE cost_records SET source_type='estimate'");
  await f.enqueue(); empty();
  f.ledger(date,'42');
  await f.enqueue();
  const token=f.eligible();
  assert.ok(token);
  await f.enqueue();
  assert.equal(f.eligible(),token);
  f.save(date,'44');
  assert.equal(f.eligible(),undefined);
  f.save(date,'0',later);
  await f.enqueue({...page,observations:[{...point,value:'0',observedAt:later}]},{...job,observedAt:later});
  const zeroToken=f.eligible();
  assert.ok(zeroToken);
  assert.notEqual(zeroToken,token);
  assert.equal(f.sql.prepare('SELECT pending_reported_cost AS cost FROM cost_anomaly_progress').get()?.cost,'0');
  f.sql.exec("UPDATE cost_anomaly_progress SET pending_reported_cost='bad'");
  f.save(date,'bad',later);
  assert.equal(f.eligible(),undefined);
  f.sql.exec(`UPDATE cost_anomaly_progress SET last_assessed_day='2026-12-02',last_assessed_generation=1,
    pending_day=NULL,pending_at=NULL,pending_token=NULL,pending_generation=NULL`);
  f.save(date,'0',later);
  await f.enqueue({...page,observations:[{...point,value:'0',observedAt:later}]},{...job,observedAt:later});
  assert.equal(f.eligible(),undefined);
});

test('account proof covers missing UTC days, exact receipt rewrites, withdrawals and ledger-only changes',async()=>{
  using f=fixture();
  f.select();
  for (const day of ['25','26','27','28','29','30']) f.save('2026-11-'+day,'0');
  f.save('2026-12-01','0');
  f.save(date,'42');
  await f.enqueue();
  const result=await loadOpenRouterCostIncidentAssessment(f.db,f.marker());
  assert.equal(result?.account.kind,'new_spend');
  assert.equal(result.account.expected,'0');
  assert.equal(result.account.baseline.usableDays,7);
  assert.equal(f.matches(result.proof),true);
  for (const wrong of [{reportedCost:'99'},{billingAccountKey:'payer'},{currency:'EUR'},{observedThrough:later},
    {sourceRecordKey:'foreign'},{connectionId:'other'}]) {
    assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,{...f.marker(),...wrong}),null);
  }
  const mutate = (edit:()=>void) => {
    f.sql.exec('SAVEPOINT attempt');
    edit();
    assert.equal(f.matches(result.proof),false);
    f.sql.exec('ROLLBACK TO attempt; RELEASE attempt');
  };
  mutate(()=>f.save('2026-11-05','7'));
  mutate(()=>f.save('2026-11-25','3'));
  mutate(()=>f.receipt('2026-11-25',null));
  mutate(()=>f.ledger('2026-11-25','3'));
  mutate(()=>f.save(date,'43'));
  f.save(date,'-0');
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,{...f.marker(),reportedCost:'-0'}),null);
  f.save(date,'42');
  mutate(()=>f.sql.prepare(`UPDATE cost_records SET completeness='partial' WHERE source_record_key=?`).run(key('2026-11-25')));
  f.ledger('2026-11-25','0',later);
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,f.marker()),null);
  f.ledger('2026-11-25','0');
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,metric_id,scope,grain,completeness,observed_at) VALUES ('one',json_array('openrouter/activity_absence',
    '2026-11-25'),'openrouter/activity_absence','provider_api',?,'USD',?,'account','daily','unknown',?)`)
    .run(openRouterActivitySourceRef,metric,later);
  assert.equal(f.matches(result.proof),false);
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,f.marker()),null);
  f.sql.exec("DELETE FROM cost_records WHERE mapping_version='openrouter/activity_absence'");
  f.receipt('2026-11-05',null,later);
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,f.marker()),null);
});

const groupBaseline = ['2026-11-24','2026-11-25','2026-11-26','2026-11-27','2026-11-28','2026-11-29','2026-11-30','2026-12-01'];
const groupPreviousAt = '2026-12-02T09:00:00.000Z';
const groupBaselineDetails = '[ [ ["P / X","0"], ["Other","42"] ], [ ["A/B","42"] ] ]';
const groupCandidateDetails = '[ [ ["P / X","1.000000000000000001"], ["Other","40.999999999999999999"] ], [ ["A/B","42"] ] ]';

function groupFixture() {
  const f = fixture();
  const details = (day:string,raw:string|null) => f.sql.prepare(
    'UPDATE openrouter_activity_receipts SET breakdowns=? WHERE connection_id=? AND charge_date=?').run(raw,'one',day);
  f.select();
  for (const day of groupBaseline) {
    f.save(day,'42.00',groupPreviousAt);
    details(day,groupBaselineDetails);
  }
  f.save(date,'42');
  details(date,groupCandidateDetails);
  const enable = () => f.sql.exec('UPDATE cost_anomaly_notification_settings SET openrouter_group_connection_id=openrouter_connection_id');
  const assess = () => loadOpenRouterCostIncidentAssessment(f.db,f.marker());
  return {...f,details,enable,assess};
}

test('scheduled group assessment retains exact receipt text, explicit zero, and normal groups for recovery',async()=>{
  using f = groupFixture();
  f.enable();
  const row = await f.assess();
  assert.equal(row?.account.kind,'normal');
  assert.ok(row.groups);
  const proof = JSON.parse(row.groups.receiptProof);
  assert.deepEqual(proof,[
    ...groupBaseline.map(day=>[day,groupPreviousAt,'42.00',groupBaselineDetails]),
    [date,at,'42',groupCandidateDetails]
  ]);
  const groups = row.groups.assessments;
  const provider = groups.find(g=>g.id==='provider/P%20%2F%20X');
  assert.ok(provider?.assessment);
  assert.equal(provider.kind,'provider');
  assert.equal(provider.label,'P / X');
  assert.equal(provider.assessment.kind,'new_spend');
  assert.equal(provider.assessment.expected,'0');
  assert.equal(provider.assessment.observed,'1.000000000000000001');
  assert.equal(provider.assessment.baseline.usableDays,8);
  assert.equal(provider.previousAmount,'0');
  assert.equal(provider.previousObservedAt,groupPreviousAt);
  const model = groups.find(g=>g.id==='model/A%2FB');
  assert.ok(model?.assessment);
  assert.equal(model.kind,'model');
  assert.equal(model.assessment.kind,'normal');
  assert.equal(model.previousAmount,'42');
  f.sql.exec("INSERT INTO cost_anomaly_thresholds VALUES ('USD','2',5000,'threshold')");
  const threshold = await f.assess();
  assert.equal(threshold?.groups?.assessments.find(g=>g.id===provider.id)?.assessment?.kind,'normal');
});

test('the default and other selected connections do not read optional details; query failure preserves the account',async()=>{
  using f = groupFixture();
  let denied = 0;
  f.sql.setAuthorizer((action,table,column)=>{
    if (action===constants.SQLITE_READ && table==='openrouter_activity_receipts' && column==='breakdowns') {
      denied++;
      return constants.SQLITE_DENY;
    }
    return constants.SQLITE_OK;
  });
  const off = await f.assess();
  assert.equal(off?.account.kind,'normal');
  assert.equal(off.groups,undefined);
  assert.equal(denied,0);
  f.enable();
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET openrouter_connection_id='other'");
  await f.assess();
  assert.equal(denied,0);
  f.select();
  f.enable();
  const unavailable = await f.assess();
  assert.equal(unavailable?.account.kind,'normal');
  assert.equal(unavailable.groups,undefined);
  assert.ok(denied>0);
});

test('a missing baseline group withholds openings but leaves explicit candidates available for recovery',async()=>{
  using f = groupFixture();
  f.enable();
  for (const day of [groupBaseline[0]!,date]) {
    for (const providers of [[['Other','42']],[['P / X','-1'],['Other','43']]]) {
      f.details(day,JSON.stringify([providers,[['A/B','42']]]));
      const result = await f.assess();
      assert.ok(result?.groups);
      const current = result.groups.assessments.find(g=>g.label==='P / X');
      if (day===date) assert.equal(current,undefined);
      else assert.deepEqual([current?.amount,current?.assessment,current?.previousAmount],['1.000000000000000001',null,'0']);
      assert.ok(result.groups.assessments.some(g=>g.label==='A/B'));
    }
    f.details(day,day===date ? groupCandidateDetails : groupBaselineDetails);
  }
  f.details(groupBaseline[0]!,null);
  const missingSplit = await f.assess();
  const recovering = missingSplit?.groups?.assessments.find(g=>g.label==='P / X');
  assert.deepEqual([recovering?.amount,recovering?.assessment,recovering?.previousAmount],['1.000000000000000001',null,'0']);
  assert.equal(JSON.parse(missingSplit!.groups!.receiptProof)[0][3],null);
  f.details('2026-12-01',null);
  const missingPreviousSplit = (await f.assess())?.groups?.assessments.find(g=>g.label==='P / X');
  assert.deepEqual([missingPreviousSplit?.previousObservedAt,missingPreviousSplit?.previousAmount],[null,null]);
  f.details(groupBaseline[0]!,groupBaselineDetails);
  f.sql.prepare('DELETE FROM openrouter_activity_receipts WHERE charge_date=?').run('2026-12-01');
  const missingYesterday = await f.assess();
  assert.ok(missingYesterday?.groups);
  assert.equal(missingYesterday.groups.assessments.length,3);
  for (const group of missingYesterday.groups.assessments) {
    assert.equal(group.previousObservedAt,null);
    assert.equal(group.previousAmount,null);
    assert.equal(group.assessment?.baseline.usableDays,7);
  }
  f.sql.prepare('DELETE FROM openrouter_activity_receipts WHERE charge_date=?').run('2026-11-30');
  assert.equal(await f.assess(),null);
});

test('scheduled limits apply to each candidate dimension and to the total UTF-8 receipt payload',async()=>{
  using f = groupFixture();
  f.enable();
  const setGroups = (count:number) => {
    const providers = Array.from({length:count},(_,i)=>['P'+i,i===0 ? '42' : '0']);
    const raw = JSON.stringify([providers,[['A/B','42']]]);
    f.sql.prepare('UPDATE openrouter_activity_receipts SET breakdowns=?').run(raw);
  };
  setGroups(16);
  assert.equal((await f.assess())?.groups?.assessments.length,17);
  setGroups(17);
  assert.deepEqual((await f.assess())?.groups?.assessments.map(g=>g.kind),['model']);
  f.sql.prepare('DELETE FROM openrouter_activity_receipts WHERE charge_date=?').run(groupBaseline[0]!);
  const base = '[[["日本語","42"]],[["A/B","42"]]]';
  const exact = base+' '.repeat(8192-Buffer.byteLength(base));
  f.sql.prepare('UPDATE openrouter_activity_receipts SET breakdowns=?').run(exact);
  assert.equal((await f.assess())?.groups?.assessments.length,2);
  f.details(date,exact+' ');
  const oversized = await f.assess();
  assert.equal(oversized?.account.kind,'normal');
  assert.equal(oversized.groups,undefined);
});

test('a rewritten baseline receipt between reads or unreadable JSON withholds optional groups',async()=>{
  using f = groupFixture();
  f.enable();
  const day = groupBaseline[0]!;
  // The fixture snapshots account rows synchronously, then yields before the optional D1 query.
  const inFlight = f.assess();
  f.save(day,'42',later);
  f.details(day,groupBaselineDetails);
  const revised = await inFlight;
  assert.equal(revised?.account.kind,'normal');
  assert.equal(revised.groups,undefined);

  f.save(day,'42.00',groupPreviousAt);
  f.sql.exec('PRAGMA ignore_check_constraints=ON');
  f.details(day,'invalid JSON');
  const invalid = await f.assess();
  assert.equal(invalid?.account.kind,'normal');
  assert.equal(invalid.groups,undefined);
});

test('scheduled details accept 1024 raw rows across both dimensions and withhold the 1025th',async()=>{
  using f = groupFixture();
  f.enable();
  f.sql.prepare('DELETE FROM openrouter_activity_receipts WHERE charge_date=?').run(groupBaseline[0]!);
  const dimension = Array.from({length:73},(_,i)=>['g'+i,i===0 ? '42' : '0']);
  for (const day of groupBaseline.slice(1)) f.details(day,JSON.stringify([dimension,dimension]));
  f.details(date,'[[["g0","42"]],[["g0","42"]]]');
  // Seven baseline receipts with 146 rows each, then two rows on the candidate day.
  const boundary = await f.assess();
  assert.deepEqual(boundary?.groups?.assessments.map(g=>g.id),['provider/g0','model/g0']);
  f.details(groupBaseline[1]!,JSON.stringify([dimension,[...dimension,['extra','0']]]));
  const exceeded = await f.assess();
  assert.equal(exceeded?.account.kind,'normal');
  assert.equal(exceeded.groups,undefined);
});
