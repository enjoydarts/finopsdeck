import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';
import { loadVercelCostAnomalies, vercelCostAnomalyDate } from '../src/lib/server/vercel-cost-anomalies.ts';
import { loadVercelCostEvidence } from '../src/lib/server/vercel-cost-evidence.ts';

const date = '2026-03-08';
const now = new Date('2026-03-10T12:00:00Z');
const team = 'team/team_fixture';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const directory = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(directory).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,directory),'utf8'));
  }
  const plans:string[] = [];
  const db = { prepare: (query:string) => ({bind: (...args:SQLInputValue[]) => ({all: () => {
    plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail)));
    return {results:sql.prepare(query).all(...args)};
  }})}) } as unknown as D1Database;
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
  connect('one');
  const read = (connectionId='one') => loadVercelCostAnomalies(db,now,{date,connectionId});
  return {sql,db,read,charge,connect,plans,[Symbol.dispose]:()=>sql.close()};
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
