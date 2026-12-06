import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { accountKey, mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';
import { loadVercelCostAnomalies, vercelCostAnomalyDate } from '../src/lib/server/vercel-cost-anomalies.ts';
import { loadVercelCostEvidence } from '../src/lib/server/vercel-cost-evidence.ts';

import type { CollectionJob } from '../src/lib/server/collector.ts';
import type { CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';
import { discardVercelCostAnomalyPending, loadVercelCostIncidentAssessment, vercelAnomalyEligible, vercelAnomalyProof, vercelAnomalyProofCtes,
  vercelCostAnomalyPendingWrites } from '../src/lib/server/vercel-cost-anomaly-tracking.ts';

const date = '2026-03-08';
const now = new Date('2026-03-10T12:00:00Z');
const team = 'team/team_fixture';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const directory = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(directory).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,directory),'utf8'));
  }
  sql.limits.exprDepth=100;
  const plans:string[] = [];
  const db = {prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>{
    const statement=sql.prepare(query);
    plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail)));
    return {all:()=>({results:statement.all(...args)}),first:()=>statement.get(...args)??null,run:()=>statement.run(...args)};
  }})} as unknown as D1Database;
  function connect(id:string) {
    sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'vercel',?,'paused','2024-01-01',0)").run(id,id);
  }
  async function charge(day:string,amount:string,kind:string|null,options:{id?:string;resource?:string;at?:string}={}) {
    const {periodStart,periodEnd} = pacificDay(day);
    const {id='one',resource=team,at=periodEnd} = options;
    const payer = await accountKey('vercel',resource.startsWith('team/') ? resource : resource.slice('organization/'.length));
    const key = JSON.stringify([vercelBilledMetric,resource,'USD',periodStart,periodEnd]);
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,focus_input_version,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,
      grain,scope,completeness,observed_at) VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)
      ON CONFLICT(connection_id,source_record_key) DO UPDATE SET billed_cost=excluded.billed_cost,observed_at=excluded.observed_at`)
      .run(id,key,vercelChargeDocs,payer,periodStart,periodEnd,day,amount,vercelBilledMetric,at);
    if (kind) sql.prepare(`INSERT OR REPLACE INTO vercel_daily_charge_provenance
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,charge_kind) VALUES (?,?,?,?,?,?)`)
      .run(id,key,at,payer,amount,kind);
  }
  function partition(day:string,products:Array<{id:string; label:string; amount:string}>,id='one') {
    sql.prepare(`INSERT OR REPLACE INTO vercel_daily_cost_breakdowns
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products)
      SELECT connection_id,source_record_key,observed_at,billing_account_key,billed_cost,?
      FROM cost_records WHERE connection_id=? AND reported_date=? AND mapping_version='vercel/2'`)
      .run(JSON.stringify(products),id,day);
  }
  connect('one');
  const read = (connectionId='one') => loadVercelCostAnomalies(db,now,{date,connectionId});
  return {sql,db,read,charge,connect,partition,plans,[Symbol.dispose]:()=>sql.close()};
}

test('Vercel dates close at Pacific midnight across both clock changes',()=>{
  for (const [day,close] of [[date,'2026-03-09T07:00:00Z'],['2026-11-01','2026-11-02T08:00:00Z']]) {
    const end = new Date(close!);
    assert.equal(vercelCostAnomalyDate(day,new Date(end.getTime()-1)),null);
    assert.equal(vercelCostAnomalyDate(undefined,end),day);
    assert.equal(vercelCostAnomalyDate(day,end),day);
  }
  for (const invalid of ['2026-02-30','2026-3-7','0000-01-29','0001-01-29',null]) assert.equal(vercelCostAnomalyDate(invalid,now),null);
  assert.equal(vercelCostAnomalyDate('0001-01-30',now),'0001-01-30');
});

test('seven verified usage dates in the preceding 28 Pacific dates qualify with exact decimals, including zero',async()=>{
  using f = fixture();
  await f.charge('2026-02-07','8','usage'); // outside the inclusive start
  await f.charge('2026-02-08','0','usage');
  for (const day of ['01','02','03','04','05']) await f.charge('2026-03-'+day,'0','usage');
  await f.charge('2026-02-09','2','adjustment');
  await f.charge('2026-02-10','0','non_usage');
  await f.charge('2026-02-11','0',null);
  await f.charge(date,'9007199254740993.000000000000000001','usage');
  const partial = (await f.read()).series[0]!;
  assert.equal(partial.assessment.reason,'insufficient_baseline');
  assert.deepEqual(partial.assessment.baseline,{start:'2026-02-08',end:date,usableDays:6});
  await f.charge('2026-03-06','0','usage');
  const series = (await f.read()).series[0]!;
  assert.equal(series.receiptState,'comparable');
  assert.equal(series.assessment.kind,'new_spend');
  assert.equal(series.assessment.delta,'9007199254740993.000000000000000001');
  assert.equal(series.reportedAmount,series.assessment.observed);
  assert.equal(series.readings.length,8);
  assert.equal(series.readings[0]?.date,'2026-02-08');
  assert.ok(f.plans.some(detail=>detail.includes('SEARCH provenance USING') && detail.includes('connection_id=? AND source_record_key=?')));
  assert.ok(!f.plans.some(detail=>detail.includes('SCAN provenance')));
});

test('a product can spike inside a flat Pacific payer and missing breakdowns never become baseline zeroes',async()=>{
  using f=fixture();
  const baseline=['2026-02-22','2026-02-23','2026-02-24','2026-02-25','2026-02-26','2026-02-27','2026-02-28'];
  const product=(id:string,amount:string,label=id)=>({id,label,amount});
  for (const day of baseline) await f.charge(day,'10','usage');
  for (const day of baseline.slice(0,6)) f.partition(day,[product('existing','10')]);
  await f.charge('2026-03-07','10','adjustment');
  f.partition('2026-03-07',[product('existing','10')]);
  await f.charge(date,'10','usage');
  f.partition(date,[product('existing','3.999999999999999999'),product('gpu/batch','6.000000000000000001','GPU batch')]);
  const partial=(await f.read()).series[0]!;
  assert.equal(partial.assessment.kind,'normal');
  assert.deepEqual(partial.products,{state:'assessed',usableDays:6,present:2,comparable:0,anomalous:0,findings:[]});

  f.partition(baseline[6]!,[product('existing','10')]);
  const complete=(await f.read()).series[0]!;
  assert.equal(complete.assessment.kind,'normal');
  const {state,usableDays,present,comparable,anomalous,findings}=complete.products;
  assert.deepEqual({state,usableDays,present,comparable,anomalous},{state:'assessed',usableDays:7,present:2,comparable:2,anomalous:1});
  const [finding]=findings;
  assert.deepEqual([finding?.id,finding?.label,finding?.assessment.kind,finding?.assessment.expected,finding?.assessment.delta],
    ['sku/gpu%2Fbatch','GPU batch','new_spend','0','6.000000000000000001']);

  f.connect('peer');
  await f.charge(date,'10','usage',{id:'peer',at:'2026-03-09T08:00:00.000Z'});
  f.partition(date,[product('existing','10')],'peer');
  const contested=(await f.read()).series[0]!;
  assert.equal(contested.assessment.kind,'normal');
  assert.equal(contested.products.state,'unavailable');
  assert.equal(contested.products.usableDays,7);
  assert.deepEqual(contested.products.findings,[]);
});

test('product anomaly review ranks five findings by exact USD increase and reports the full count',async()=>{
  using f=fixture();
  for (let offset=0;offset<7;offset++) {
    const day='2026-02-'+(22+offset);
    await f.charge(day,'1','usage');
    f.partition(day,[{id:'baseline-only',label:'Baseline only',amount:'1'}]);
  }
  await f.charge(date,'28','usage');
  f.partition(date,Array.from({length:7},(_,i)=>({id:'sku-'+(i+1),label:'SKU '+(i+1),amount:String(i+1)})));
  const {anomalous,findings}=(await f.read()).series[0]!.products;
  assert.equal(anomalous,7);
  assert.deepEqual(findings.map(({id,assessment})=>[id,assessment.delta]),
    [['sku/sku-7','7'],['sku/sku-6','6'],['sku/sku-5','5'],['sku/sku-4','4'],['sku/sku-3','3']]);
  const focused=await loadVercelCostAnomalies(f.db,now,{connectionId:'one',date,focusedProduct:'sku/sku-1'});
  assert.deepEqual(focused.series[0]!.products.findings.map(({id})=>id),
    ['sku/sku-1','sku/sku-7','sku/sku-6','sku/sku-5','sku/sku-4']);
});

test('a billed fee cannot create a product usage anomaly and the historical coverage remains visible',async()=>{
  using f=fixture();
  const baseline='2026-03-04';
  await f.charge(baseline,'1','usage');
  f.partition(baseline,[{id:'edge',label:'Edge',amount:'1'}]);
  await f.charge(date,'12','non_usage');
  f.partition(date,[{id:'edge',label:'Edge',amount:'12'}]);
  const series=(await f.read()).series[0]!;
  assert.equal(series.receiptState,'non_usage');
  assert.deepEqual(series.products,{state:'unavailable',usableDays:1,present:0,comparable:0,anomalous:0,findings:[]});
});

test('only matching revision, payer and exact billed amount classify the candidate; existing evidence stays independent',async()=>{
  using f = fixture();
  await f.charge(date,'7',null);
  const state = async ()=>(await f.read()).series[0]!;
  assert.equal((await state()).receiptState,'unclassified');
  for (const kind of ['adjustment','non_usage','unclassified']) {
    await f.charge(date,'7',kind);
    const series = await state();
    assert.equal(series.receiptState,kind);
    assert.equal(series.assessment.kind,'unavailable');
    assert.equal(series.assessment.reason,kind==='adjustment'?'excluded_adjustment':'missing_candidate');
    assert.equal(series.observedAt,pacificDay(date).periodEnd);
    assert.equal(series.reportedAmount,'7');
    assert.equal(series.assessment.observed,null);
    assert.deepEqual(series.readings,[]);
  }
  for (const update of ["billed_cost='8'","observed_at='2026-03-10T09:00:00.000Z'","billing_account_key=printf('%064d',0)"]) {
    await f.charge(date,'7','usage');
    f.sql.exec('UPDATE vercel_daily_charge_provenance SET '+update);
    assert.equal((await state()).receiptState,'unclassified');
  }
  await f.charge(date,'7','usage');
  await f.charge(date,'7',null,{at:'2026-03-10T08:00:00.000Z'});
  assert.equal((await state()).receiptState,'unclassified');
  // Existing comparison and forecast readers do not depend on the classification table.
  f.sql.exec('DROP TABLE vercel_daily_charge_provenance');
  const evidence = await loadVercelCostEvidence(f.db,{start:date,end:'2026-03-09'},now.toISOString(),'one');
  assert.equal(evidence.rows[0]?.amount,'7');
});

test('scope selection, peer classifications and withdrawal protect each saved payer and Pacific day',async()=>{
  using f = fixture();
  f.connect('peer');
  f.connect('other');
  assert.equal((await loadVercelCostAnomalies(f.db,now,{date})).state,'ambiguous_scope');
  assert.equal((await f.read('absent')).state,'no_connection');
  const seen = '2026-03-09T08:00:00.000Z';
  await f.charge(date,'7','usage',{at:seen});
  await f.charge(date,'7','adjustment',{id:'peer'});
  await f.charge(date,'100','non_usage',{id:'other',resource:'organization/org_other',at:seen});
  const receipt = async ()=>(await f.read()).series[0]!.receiptState;
  assert.equal(await receipt(),'comparable');
  await f.charge(date,'7','adjustment',{id:'peer',at:seen});
  assert.equal(await receipt(),'unclassified');
  await f.charge(date,'7','usage',{id:'peer',at:seen});
  assert.equal(await receipt(),'comparable');
  await f.charge(date,'7',null,{id:'peer',at:'2026-03-09T09:00:00.000Z'});
  assert.equal(await receipt(),'unclassified');
  await f.charge(date,'8','usage',{id:'peer',at:'2026-03-09T09:00:00.000Z'});
  assert.equal(await receipt(),'missing');
  assert.equal((await f.read()).series[0]?.reportedAmount,null);
  const {periodStart,periodEnd} = pacificDay(date);
  const payer = await accountKey('vercel',team);
  const withdrawn = '2026-03-09T10:00:00.000Z';
  await f.charge(date,'8','usage',{at:withdrawn});
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('peer',?,'vercel/empty-report','provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
    .run(JSON.stringify(['vercel/empty-report',payer,periodStart,withdrawn]),vercelChargeDocs,payer,periodStart,periodEnd,team,vercelBilledMetric,withdrawn);
  assert.equal(await receipt(),'missing');
  await f.charge(date,'0','usage',{at:'2026-03-09T11:00:00.000Z'});
  assert.equal(await receipt(),'comparable');
});

test('unrecognized and inconsistent stored categories cannot introduce a comparable day',async()=>{
  using f = fixture();
  await f.charge(date,'0','usage');
  f.sql.exec("PRAGMA ignore_check_constraints=ON; UPDATE vercel_daily_charge_provenance SET charge_kind=zeroblob(1000000)");
  let series = (await f.read()).series[0]!;
  assert.equal(series.receiptState,'unclassified');
  assert.equal(series.reportedAmount,'0');
  assert.deepEqual(series.readings,[]);
  await f.charge(date,'-2','usage');
  series = (await f.read()).series[0]!;
  assert.equal(series.receiptState,'unclassified');
  assert.equal(series.reportedAmount,'-2');
  assert.deepEqual(series.readings,[]);
  f.sql.exec("UPDATE cost_records SET mapping_version='vercel/legacy_utc_day'");
  assert.equal((await f.read()).series[0]?.receiptState,'missing');
});

test('a payer change is ambiguous and an oversized scan returns no partial series',async()=>{
  using f = fixture();
  await f.charge(date,'1','usage');
  await f.charge('2026-03-07','7','usage',{resource:'organization/org_previous'});
  assert.equal((await f.read()).state,'ambiguous_scope');
  for (let index=0;index<512;index++) {
    await f.charge(date,'4',null,{resource:'team/team_fixture'+index});
  }
  const report = await f.read();
  assert.equal(report.state,'too_many');
  assert.deepEqual(report.series,[]);
});

test('USD workspace thresholds govern spikes and sustained increases in a directly billed organization',async()=>{
  using f = fixture();
  const organization = {resource:'organization/org_fixture'};
  for (const day of ['22','23','24','25','26','27','28']) await f.charge('2026-02-'+day,'4','usage',organization);
  await f.charge(date,'8','usage',organization);
  f.sql.exec(`INSERT INTO cost_anomaly_thresholds(currency,minimum_absolute_increase,minimum_relative_increase_bps,revision)
    VALUES ('USD','4.000001',5000,'custom')`);
  let series = (await f.read()).series[0]!;
  assert.equal(series.assessment.kind,'normal');
  assert.equal(series.assessment.thresholds.minimumAbsoluteIncrease,'4.000001');
  await f.charge(date,'8.000001000000000001','usage',organization);
  assert.equal((await f.read()).series[0]?.assessment.kind,'spike');
  await f.charge('2026-03-06','5','usage',organization);
  await f.charge('2026-03-07','6','usage',organization);
  series = (await f.read()).series[0]!;
  assert.equal(series.assessment.kind,'sustained_increase');
  assert.deepEqual(series.assessment.evidence.map(({date})=>date),['2026-03-06','2026-03-07',date]);
});

test('only the selected routine receipt can queue a classified Pacific day across a 25-hour fall-back',async()=>{
  using f=fixture();
  const day='2026-11-01';
  const {periodStart,periodEnd}=pacificDay(day);
  const observedAt='2026-11-02T08:15:00.000Z';
  const job:CollectionJob={connectionId:'one',generation:0,leaseToken:'lease',observedAt:periodEnd};
  const point:ProviderObservation={metricId:vercelBilledMetric,resourceId:team,kind:'cost',unit:'money',value:'0',
    currency:'USD',quality:'actual',source:'api',completeness:'complete',coverage:'account',reportedDate:day,
    periodStart,periodEnd,observedAt,costEvidence:{focusInputVersion:'1.3',billingAccountId:'team_fixture',
      billedCost:'0',vercelChargeKind:'usage'}};
  const page:CollectionPage={observations:[point],sources:[{id:'vercel_team_billing',status:'available'}]};
  const records=await mapCostRecords('vercel','one',[point]);
  assert.equal(records.length,1);
  const enqueue=(lease=job,receipt=page,rows=records)=>{
    for (const statement of vercelCostAnomalyPendingWrites(f.db,lease,rows,receipt)) statement.run();
  };
  const token=()=>f.sql.prepare(`SELECT p.pending_token AS token FROM cost_anomaly_progress p
    JOIN connections c ON c.id=p.connection_id WHERE ${vercelAnomalyEligible}`).get()?.token;
  f.sql.exec("UPDATE connections SET status='connected',lease_token='lease'");
  await f.charge(day,'0','usage',{at:observedAt});
  enqueue();
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET vercel_connection_id='one'");
  enqueue({...job,historyDate:day});
  enqueue({...job,generation:1});
  enqueue({...job,leaseToken:'expired'});
  enqueue({...job,observedAt:'2026-11-02T07:59:59.999Z'});
  enqueue(job,{...page,error:'upstream_error'});
  enqueue(job,{...page,sources:[{id:'vercel_team_billing',status:'unavailable'}]});
  enqueue(job,{...page,nextCursor:'more'});
  enqueue(job,page,[records[0]!,records[0]!]);
  enqueue(job,{observations:[{...point,costEvidence:{...point.costEvidence,vercelChargeKind:'non_usage'}}]});
  for (const kind of ['unclassified','adjustment','non_usage']) {
    await f.charge(day,'0',kind,{at:observedAt});
    enqueue();
  }
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM cost_anomaly_progress').get()?.n,0);
  await f.charge(day,'0','usage',{at:observedAt});
  enqueue();
  const first=token();
  assert.ok(first);
  enqueue();
  assert.equal(token(),first);
  f.sql.prepare('INSERT INTO vercel_cost_anomaly_assessed_days VALUES (?,?)').run(records[0]!.billingAccountKey,day);
  assert.equal(token(),undefined);
  assert.equal(f.sql.prepare('SELECT pending_at FROM cost_anomaly_progress').get()?.pending_at,observedAt);
});

test('scheduled proof uses the manual 23-hour spring day, and rechecks local, same-payer and withdrawn evidence',async()=>{
  using f=fixture();
  const at='2026-03-09T08:00:00.000Z',clock=new Date('2026-03-09T10:00:00.000Z');
  const {periodStart,periodEnd}=pacificDay(date);
  const payer=await accountKey('vercel',team);
  const sourceKey=JSON.stringify([vercelBilledMetric,team,'USD',periodStart,periodEnd]);
  const amount='9007199254740993.000000000000000001';
  const pending:CostAnomalyPending={provider:'vercel',metricId:vercelBilledMetric,connectionId:'one',currency:'USD',
    token:'pending',generation:0,date,observedThrough:at,billingAccountKey:payer,sourceRecordKey:sourceKey,reportedCost:amount};
  f.connect('peer');
  f.connect('other');
  f.sql.exec("UPDATE connections SET status='connected'; UPDATE cost_anomaly_notification_settings SET vercel_connection_id='one'");
  f.sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_generation,pending_day,pending_token,
    pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost)
    VALUES ('one',?,'USD',0,?,'pending',?,?,?,?)`).run(vercelBilledMetric,date,at,payer,sourceKey,amount);
  await f.charge(date,amount,'usage',{at});
  const assess=()=>loadVercelCostIncidentAssessment(f.db,pending,clock);
  const insufficient=await assess();
  assert.equal(insufficient?.account,null);
  const savedToken=()=>f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token;
  for (const day of ['01','02','03','04','05','06','07']) await f.charge('2026-03-'+day,'10','usage');
  await discardVercelCostAnomalyPending(f.db,pending,insufficient!.proof);
  assert.equal(savedToken(),pending.token); // The missing history arrived after the negative assessment.
  const report=await assess();
  assert.ok(report);
  const manual=await loadVercelCostAnomalies(f.db,clock,{date,connectionId:'one'});
  assert.deepEqual(report.account,manual.series[0]!.assessment);
  assert.equal(report.previousComparableAmount,'10');
  const matches=(proof:string)=>Boolean(f.sql.prepare(`WITH ${vercelAnomalyProofCtes} SELECT 1
    FROM cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id WHERE ${vercelAnomalyEligible} AND ${vercelAnomalyProof}`)
    .get('one',vercelBilledMetric,'USD',date,0,'pending',clock.toISOString(),at,payer,sourceKey,amount,'1',5000,proof));
  await f.charge(date,'400','adjustment',{id:'other',resource:'organization/org_unrelated',at});
  assert.equal(matches(report.proof),true);
  await f.charge('2026-03-07','10','non_usage',{id:'peer'});
  assert.equal(matches(report.proof),false);
  assert.equal((await assess())?.account,null); // Only six comparable baseline dates remain.
  await f.charge('2026-03-07','10','usage',{id:'peer'});
  const second=await assess();
  assert.ok(second);
  assert.equal(matches(second.proof),true);
  await f.charge('2026-03-01','12','usage',{id:'peer',at:'2026-03-09T10:01:00.000Z'});
  assert.equal(matches(second.proof),false); // Evidence landed after the assessment clock.
  f.sql.exec("DELETE FROM cost_records WHERE connection_id='peer' AND reported_date='2026-03-01'");
  assert.equal(matches(second.proof),true);
  await f.charge(date,amount,'adjustment',{id:'peer',at});
  assert.equal(matches(second.proof),false);
  const conflict=await assess();
  assert.equal(conflict?.account,null);
  await f.charge(date,amount,'usage',{id:'peer',at});
  await discardVercelCostAnomalyPending(f.db,pending,conflict!.proof);
  assert.equal(savedToken(),pending.token); // The tied peer now confirms the selected receipt.
  const third=await assess();
  assert.ok(third);
  const previous=pacificDay('2026-03-07');
  const withdrawn=clock.toISOString();
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('peer',?,'vercel/team-payer-change','provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
    .run(JSON.stringify(['vercel/team-payer-change',payer,previous.periodStart,withdrawn]),vercelChargeDocs,payer,
      previous.periodStart,previous.periodEnd,team,vercelBilledMetric,withdrawn);
  assert.equal(matches(third.proof),false);
  const withdrawnReport=await assess();
  assert.equal(withdrawnReport?.account,null);
  await discardVercelCostAnomalyPending(f.db,pending,withdrawnReport!.proof);
  assert.equal(savedToken(),null);
  assert.equal(await assess(),null); // No current pending marker.
  for (const index of ['vercel_comparison_payer_day','vercel_comparison_connection_day','vercel_comparison_marker_scopes',
      'vercel_billing_day_marker_payer']) assert.ok(f.plans.some(detail=>detail.includes(index)),index);
});

test('scheduled SKU evidence requires consent and detects later local, peer and missing-partition changes',async()=>{
  using f=fixture();
  const clock=new Date('2026-03-09T08:00:00Z');
  const {periodStart,periodEnd}=pacificDay(date);
  const payer=await accountKey('vercel',team);
  const key=JSON.stringify([vercelBilledMetric,team,'USD',periodStart,periodEnd]);
  const pending:CostAnomalyPending={provider:'vercel',metricId:vercelBilledMetric,connectionId:'one',currency:'USD',
    token:'pending',generation:0,date,observedThrough:periodEnd,billingAccountKey:payer,sourceRecordKey:key,reportedCost:'10'};
  f.sql.exec("UPDATE connections SET status='connected'; UPDATE cost_anomaly_notification_settings SET vercel_connection_id='one'");
  f.sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_generation,pending_day,pending_token,
    pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost)
    VALUES ('one',?,'USD',0,?,'pending',?,?,?,'10')`).run(vercelBilledMetric,date,periodEnd,payer,key);
  await f.charge(date,'10','usage');
  const assess=()=>loadVercelCostIncidentAssessment(f.db,pending,clock);
  const off=await assess();
  assert.equal(off?.monitorProducts,false);
  assert.equal(off.productProof,null);
  assert.equal(off.account,null);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET vercel_product_connection_id='one'");
  await discardVercelCostAnomalyPending(f.db,pending,off.proof);
  const missing=await assess();
  assert.equal(missing?.monitorProducts,true);
  assert.equal(missing.account?.reason,'insufficient_baseline');
  assert.equal(missing.account.observed,'10');
  assert.ok(missing.productProof);
  assert.deepEqual(missing.products,{days:[]});
  const {vercelProductIncidentProofCtes,vercelProductIncidentProofCurrent}=await import('../src/lib/server/vercel-product-incident-evidence.ts');
  const matches=(proof:string)=>f.sql.prepare(`WITH ${vercelProductIncidentProofCtes('?1','?2','?3')}
    SELECT ${vercelProductIncidentProofCurrent('?3')} AS current`).get('one',payer,proof)?.current===1;
  assert.equal(matches(missing.productProof),true);
  const group={id:'storage/Δ',label:'Storage',amount:'10'};
  f.partition(date,[group]);
  assert.equal(matches(missing.productProof),false);
  const ready=await assess();
  assert.ok(ready?.productProof);
  assert.deepEqual(ready.products,{days:[{date,observedAt:periodEnd,products:[{...group,id:'sku/storage%2F%CE%94'}]}]});
  assert.equal(matches(ready.productProof),true);
  const {loadVercelProductOpeningEvidence}=await import('../src/lib/server/vercel-cost-anomaly-tracking.ts');
  const opening=()=>loadVercelProductOpeningEvidence(f.db,'one',payer,date,clock);
  assert.deepEqual((await opening())?.products,ready.products);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET vercel_product_connection_id=NULL");
  assert.equal(await opening(),null);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET vercel_product_connection_id='one'");
  assert.equal(await loadVercelProductOpeningEvidence(f.db,'one','0'.repeat(64),date,clock),null);
  f.connect('peer');
  await f.charge(date,'10','usage',{id:'peer',at:'2026-03-09T08:01:00.000Z'});
  f.partition(date,[{...group,id:'conflicting'}],'peer');
  assert.equal(matches(ready.productProof),false);
  f.partition(date,[{...group,label:'Localized display label'}],'peer');
  assert.equal(matches(ready.productProof),true);
  f.partition(date,[{...group,amount:'11'},{id:'credit',label:'credit',amount:'-1'}]);
  assert.equal(matches(ready.productProof),false);
  assert.deepEqual((await assess())?.products,{days:[]});
  assert.equal(await opening(),null);
});

test('scheduled partitions cap SKU-days and complete UTF-8 proof bytes independently of manual report limits',async()=>{
  using f=fixture();
  const clock=new Date('2026-03-09T08:00:00Z');
  const {periodStart,periodEnd}=pacificDay(date);
  const payer=await accountKey('vercel',team);
  const key=JSON.stringify([vercelBilledMetric,team,'USD',periodStart,periodEnd]);
  const pending:CostAnomalyPending={provider:'vercel',metricId:vercelBilledMetric,connectionId:'one',currency:'USD',
    token:'pending',generation:0,date,observedThrough:periodEnd,billingAccountKey:payer,sourceRecordKey:key,reportedCost:'1'};
  f.sql.exec("UPDATE connections SET status='connected'; UPDATE cost_anomaly_notification_settings SET vercel_connection_id='one',vercel_product_connection_id='one'");
  f.sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_generation,pending_day,pending_token,
    pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost)
    VALUES ('one',?,'USD',0,?,'pending',?,?,?,'1')`).run(vercelBilledMetric,date,periodEnd,payer,key);
  const assess=()=>loadVercelCostIncidentAssessment(f.db,pending,clock);
  const groups=(count:number,label:string)=>Array.from({length:count},(_,i)=>({id:String(i),label,amount:i?'0':'1'}));
  const dates=Array.from({length:9},(_,i)=>new Date(Date.parse(date)-i*86400000).toISOString().slice(0,10));
  for (const day of dates) {await f.charge(day,'1','usage');f.partition(day,groups(128,'P'));}
  const overCount=await assess();
  assert.deepEqual(overCount?.products,{days:[]});
  f.sql.prepare(`DELETE FROM vercel_daily_cost_breakdowns WHERE source_record_key IN (
    SELECT source_record_key FROM cost_records WHERE connection_id='one' AND reported_date=?)`).run(dates[8]!);
  const capped=await assess();
  assert.equal(capped?.products?.days.length,8);
  assert.ok(capped.productProof && Buffer.byteLength(capped.productProof)<=65536);
  for (const day of dates) f.partition(day,groups(32,'é'.repeat(95)));
  const overBytes=await assess();
  assert.ok(overBytes?.productProof && Buffer.byteLength(overBytes.productProof)<=65536);
  assert.deepEqual(overBytes.products,{days:[]});
  assert.equal((await f.read()).series[0]?.products.usableDays,8);
  const {vercelProductIncidentProofCtes,vercelProductIncidentProofCurrent}=await import('../src/lib/server/vercel-product-incident-evidence.ts');
  const matches=(proof:string)=>f.sql.prepare(`WITH ${vercelProductIncidentProofCtes('?1','?2','?3')}
    SELECT ${vercelProductIncidentProofCurrent('?3')} AS current`).get('one',payer,proof)?.current===1;
  assert.equal(matches(overBytes.productProof),true);
  // Exactly 64 KiB includes JSON escaping, the revision input and envelope fields.
  const byDate=new Map(dates.map(day=>[day,groups(32,'P')]));
  const envelope=JSON.parse(overBytes.productProof);
  envelope.signature=envelope.input.map((revision:string[],index:number)=>[index,JSON.stringify(byDate.get(revision[2]!.slice(0,10)))]);
  let padding=65536-Buffer.byteLength(JSON.stringify(envelope));
  for (const [day,partition] of byDate) {
    for (const group of partition) {
      const chars=Math.min(padding,240);
      group.label+='a'.repeat(chars);
      padding-=chars;
    }
    f.partition(day,partition);
  }
  assert.equal(padding,0);
  const exact=await assess();
  assert.equal(exact?.products?.days.length,dates.length);
  assert.equal(Buffer.byteLength(exact!.productProof!),65536);
  byDate.get(date)![0]!.label+='a';
  f.partition(date,byDate.get(date)!);
  assert.deepEqual((await assess())?.products,{days:[]});
  f.partition(date,groups(1,'P'));
  assert.equal(matches(overBytes.productProof),false);
});
