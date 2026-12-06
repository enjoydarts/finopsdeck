import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { loadMoonshotCostEvidence } from '../src/lib/server/moonshot-cost-evidence.ts';
import { loadMoonshotCostAnomalies, loadMoonshotCostIncidentAssessment, moonshotCostAnomalyDate } from '../src/lib/server/moonshot-cost-anomalies.ts';
import { moonshotAnomalyProof } from '../src/lib/server/moonshot-cost-anomaly-tracking.ts';
import type { CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';

const range = {start:'2026-11-30',end:'2026-12-03',observedThrough:'2026-12-03T05:00:00.000Z'};
const metric = 'moonshot.daily_billed_fee';
const payer = 'b'.repeat(64);
const bill = 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills';
const mainlandBill = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
const anomalyDate = '2026-12-02';
const anomalyReady = new Date('2026-12-02T23:00:00.000Z');
const dayFrom = (date:string,offset:number) => new Date(Date.parse(date) + offset * 86_400_000).toISOString().slice(0,10);

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const plans:string[] = [];
  const db = {prepare:(query:string) => ({bind:(...args:SQLInputValue[]) => ({first:()=>sql.prepare(query).get(...args),all:() => {
    plans.push(sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>row.detail).join('\n'));
    return {results:sql.prepare(query).all(...args)};
  }})})} as unknown as D1Database;
  const connect = (id:string,provider='moonshot') => sql.prepare(`INSERT INTO connections
    (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected','2026-01-01',0)`).run(id,provider,id);
  function receipt(id:string,date:string,amount:string|null,options:{
    currency?:'CNY'|'USD'; payer?:string; observedAt?:string; key?:string
  }={}) {
    const {currency='USD',payer:account=payer} = options;
    const {periodStart,periodEnd,readyAt} = moonshotReportingDay(date);
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
      metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(id,options.key ?? JSON.stringify([metric,account,date]),amount===null?'moonshot/empty_daily_bill':'moonshot/1',
        currency==='CNY'?mainlandBill:bill,account,currency,periodStart,periodEnd,date,amount,metric,
        amount===null?'unknown':'complete',options.observedAt ?? readyAt);
  }
  return {sql,db,plans,connect,receipt,[Symbol.dispose]:()=>sql.close()};
}

test('Moonshot scheduled proof binds all 29 native dates, exact marker, selected organization and current peer vetoes',async()=>{
  using f = fixture();
  f.connect('one'); f.connect('peer');
  const date = anomalyDate, at = anomalyReady.toISOString(), previous = dayFrom(date,-1);
  const pending:CostAnomalyPending = {provider:'moonshot',metricId:metric,currency:'CNY',date,
    reportedCost:'92233720368547.75807',connectionId:'one',generation:1,token:'live',observedThrough:at,
    billingAccountKey:payer,sourceRecordKey:JSON.stringify([metric,payer,date])};
  const cny = {currency:'CNY'} as const;
  const save = (day:string,amount:string|null,owner='one')=>f.receipt(owner,day,amount,cny);
  for(let offset=-8;offset<0;offset++) save(dayFrom(date,offset),'0');
  save(date,pending.reportedCost!);
  const assess = () => loadMoonshotCostIncidentAssessment(f.db,pending,anomalyReady);
  f.sql.exec("UPDATE connections SET generation=1; UPDATE cost_anomaly_notification_settings SET moonshot_connection_id='one'");
  f.sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
    pending_token,pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost)
    VALUES ('one',?,'CNY',?,1,'live',?,?,?,?)`).run(metric,date,at,payer,pending.sourceRecordKey,pending.reportedCost!);
  const assessment = await assess();
  assert.equal(assessment?.account.kind,'new_spend');
  assert.equal(assessment.previousComparableAmount,'0');
  const args = [null,null,null,null,null,null,at,null,null,null,null,null,null,assessment.proof];
  const check = `SELECT 1 FROM cost_anomaly_progress p WHERE ${moonshotAnomalyProof}`;
  const matches = () => Boolean(f.sql.prepare(check).get(...args));
  const plan = f.sql.prepare('EXPLAIN QUERY PLAN '+check).all(...args).map(row=>row.detail).join('\n');
  assert.match(plan,/SEARCH m USING (?:COVERING )?INDEX moonshot_bill_observation \(connection_id=\? AND reported_date>\? AND reported_date<\?\)/);
  assert.match(plan,/SEARCH peer USING INDEX moonshot_bill_peer_revision \(source_record_key=\? AND observed_at>\?\)/);
  assert.equal(matches(),true);
  for (const wrong of [{token:'old'},{generation:2},{billingAccountKey:'b'},{reportedCost:'2'},{currency:'USD'},
    {observedThrough:'2026-12-02T23:00:00.001Z'},{sourceRecordKey:null}]) {
    assert.equal(await loadMoonshotCostIncidentAssessment(f.db,{...pending,...wrong},anomalyReady),null);
  }
  assert.equal(await loadMoonshotCostIncidentAssessment(f.db,pending,new Date('2026-12-03T23:00:00Z')),null);
  const change = (mutate:()=>void,expected:boolean) => {
    f.sql.exec('SAVEPOINT mutation'); mutate(); assert.equal(matches(),expected);
    f.sql.exec('ROLLBACK TO mutation; RELEASE mutation');
  };
  change(()=>save(dayFrom(date,-29),'5'),true);
  change(()=>save(dayFrom(date,-28),'5'),false);
  change(()=>save(previous,'2'),false);
  change(()=>save(previous,null),false);
  change(()=>save(date,'1'),false);
  change(()=>save(previous,'3','peer'),false);
  change(()=>save(date,null,'peer'),false);
  change(()=>save(previous,'invalid','peer'),true);
  change(()=>save(dayFrom(date,-28),'5','peer'),true);
  change(()=>f.receipt('one',previous,null,{...cny,payer:'a'.repeat(64)}),false);
  change(()=>f.receipt('one',previous,'0',{...cny,observedAt:'2026-12-02T23:00:00.001Z'}),false);
  save(previous,null,'peer');
  assert.equal((await assess())?.previousComparableAmount,null);
  save(date,'0','peer');
  assert.equal(await assess(),null);
});

test('Moonshot anomaly cutoff uses the Shanghai publication boundary and permits older saved dates',() => {
  const early = new Date(anomalyReady.getTime() - 1);
  assert.equal(moonshotCostAnomalyDate(undefined,early),'2026-12-01');
  assert.equal(moonshotCostAnomalyDate(anomalyDate,early),null);
  assert.equal(moonshotCostAnomalyDate(undefined,anomalyReady),anomalyDate);
  assert.equal(moonshotCostAnomalyDate(anomalyDate,anomalyReady),anomalyDate);
  assert.equal(moonshotCostAnomalyDate('2026-02-29',anomalyReady),null);
  assert.equal(moonshotCostAnomalyDate('2025-12-02',anomalyReady),'2025-12-02');
  assert.equal(moonshotCostAnomalyDate('0000-01-28',anomalyReady),null);
});

test('Moonshot anomaly review scores one verified organization using exact native CNY and the configured threshold',async () => {
  using f = fixture();
  f.connect('one');
  f.connect('inference');
  const native = {currency:'CNY'} as const;
  f.receipt('one',dayFrom(anomalyDate,-29),'100',native);
  for (let day=-7;day<0;day++) f.receipt('one',dayFrom(anomalyDate,day),'92233720368540.75806',native);
  f.receipt('one',anomalyDate,'92233720368547.75807',native);
  f.sql.prepare('INSERT INTO cost_anomaly_thresholds VALUES (?,?,?,?)').run('CNY','1',0,'fixture');
  const before = f.sql.prepare('SELECT total_changes() AS count').get()?.count;
  const report = await loadMoonshotCostAnomalies(f.db,anomalyReady);
  assert.equal(f.sql.prepare('SELECT total_changes() AS count').get()?.count,before);
  assert.deepEqual([report.provider,report.state,report.reportingTimeZone,report.date,report.sourceRef],
    ['moonshot','assessed','Asia/Shanghai',anomalyDate,mainlandBill]);
  assert.deepEqual(report.connection,{id:'one',label:'one'});
  const result = report.series[0]!;
  assert.deepEqual([result.receiptState,result.observedAt,result.assessment.currency,result.assessment.kind,
    result.assessment.observed,result.assessment.expected,result.assessment.delta,result.assessment.baseline],
  ['comparable',anomalyReady.toISOString(),'CNY','spike','92233720368547.75807','92233720368540.75806','7.00001',
    {start:'2026-11-04',end:anomalyDate,usableDays:7}]);
  assert.equal(result.readings.length,8);
  assert.deepEqual(result.readings[0],{date:'2026-11-25',amount:'92233720368540.75806',observedAt:'2026-11-25T23:00:00.000Z'});
  assert.deepEqual(result.readings.at(-1),{date:anomalyDate,amount:'92233720368547.75807',observedAt:anomalyReady.toISOString()});
  assert.equal(f.plans.length,3);
  assert.match(f.plans[0]!,/SEARCH m USING (?:COVERING )?INDEX moonshot_bill_observation/);
  f.sql.exec("UPDATE cost_anomaly_thresholds SET minimum_absolute_increase='8' WHERE currency='CNY'");
  assert.equal((await loadMoonshotCostAnomalies(f.db,anomalyReady)).series[0]?.assessment.kind,'normal');
});

test('Moonshot review distinguishes missing, contradicted, withdrawn and explicit zero without taking a peer amount',async () => {
  using f = fixture();
  f.connect('one');
  f.connect('peer');
  for (let day=-7;day<0;day++) f.receipt('one',dayFrom(anomalyDate,day),'0');
  const now = new Date('2026-12-03T05:00:00.000Z');
  const read = async () => (await loadMoonshotCostAnomalies(f.db,now,{connectionId:'one'})).series[0]!;
  f.receipt('peer',anomalyDate,'9');
  assert.equal((await loadMoonshotCostAnomalies(f.db,now)).state,'ambiguous_scope');
  assert.equal((await read()).receiptState,'missing');
  assert.ok((await read()).readings.every(reading=>reading.date<anomalyDate));
  f.receipt('one',anomalyDate,'2');
  assert.equal((await read()).receiptState,'conflicting');
  assert.equal((await read()).assessment.observed,null);
  assert.ok((await read()).readings.every(reading=>reading.date<anomalyDate));
  f.receipt('one',anomalyDate,'2',{observedAt:'2026-12-03T01:00:00.000Z'});
  assert.deepEqual([(await read()).receiptState,(await read()).assessment.kind],['comparable','new_spend']);
  f.receipt('one',anomalyDate,null,{observedAt:'2026-12-03T02:00:00.000Z'});
  assert.deepEqual([(await read()).receiptState,(await read()).assessment.observed],['withdrawn',null]);
  f.receipt('one',anomalyDate,'0',{observedAt:'2026-12-03T03:00:00.000Z'});
  assert.deepEqual([(await read()).receiptState,(await read()).assessment.observed,(await read()).assessment.kind],
    ['comparable','0','normal']);
  f.receipt('one','2026-11-29','10',{payer:'f'.repeat(64)});
  const mixed = await loadMoonshotCostAnomalies(f.db,now,{connectionId:'one'});
  assert.equal(mixed.state,'ambiguous_scope');
  assert.equal(mixed.sourceRef,null);
  assert.deepEqual(mixed.series,[]);
  assert.equal((await loadMoonshotCostAnomalies(f.db,now,{connectionId:'unknown'})).state,'no_connection');
});

test('Moonshot product review finds a new product charge under a stable organization total', async () => {
  using f = fixture();
  f.sql.limits.exprDepth = 100;
  f.connect('one');
  const native = {currency:'CNY'} as const;
  const candidate = (concept:string,amount:string) => ({id:'product/'+concept+'/capability/usage',
    label:concept+' · capability · usage',amount,cash:amount,voucher:'0'});
  const proof = (date:string, products:ReturnType<typeof candidate>[]) => {
    const {periodStart,periodEnd,readyAt} = moonshotReportingDay(date);
    f.sql.prepare(`INSERT OR REPLACE INTO moonshot_daily_product_receipts(connection_id,source_record_key,observed_at,
      billing_account_key,currency,reported_date,charge_period_start,charge_period_end,reported_cost,proof)
      VALUES ('one',?, ?,?,'CNY',?,?,?,'20',?)`).run(JSON.stringify([metric,payer,date]),readyAt,payer,date,periodStart,
      periodEnd,JSON.stringify({cash:'20',voucher:'0',products:products.toSorted((a,b)=>a.id<b.id ? -1 : 1)}));
  };
  f.sql.prepare('INSERT INTO cost_anomaly_thresholds VALUES (?,?,?,?)').run('CNY','1',0,'fixture');
  for (let offset=-7;offset<=0;offset++) {
    const date=dayFrom(anomalyDate,offset);
    f.receipt('one',date,'20',native);
    if (offset < -1) proof(date,[candidate('Inference','20')]);
  }
  proof(anomalyDate,[candidate('Inference','12'),candidate('Search','8')]);
  const review = async () => (await loadMoonshotCostAnomalies(f.db,anomalyReady)).series[0]!;
  const insufficient=await review();
  assert.equal(insufficient.assessment.kind,'normal');
  assert.deepEqual([insufficient.products.state,insufficient.products.usableDays,insufficient.products.present,
    insufficient.products.comparable,insufficient.products.anomalous,insufficient.products.findings],
    ['assessed',6,2,0,0,[]]);

  proof(dayFrom(anomalyDate,-1),[candidate('Inference','20')]);
  const proven=(await review()).products;
  assert.deepEqual([proven.usableDays,proven.comparable,proven.anomalous],[7,2,1]);
  const [search]=proven.findings;
  assert.deepEqual([search?.id,search?.assessment.currency,search?.assessment.kind,search?.assessment.observed,
    search?.assessment.expected,search?.assessment.delta],
    ['product/Search/capability/usage','CNY','new_spend','8','0','8']);
  assert.equal(proven.sourceRef,'https://platform.kimi.com/docs/admin-api/billing-product-bills');

  f.sql.exec("UPDATE moonshot_daily_product_receipts SET proof=NULL WHERE reported_date='2026-12-02'");
  const withdrawn=await review();
  assert.equal(withdrawn.assessment.kind,'normal');
  assert.equal(withdrawn.products.state,'unavailable');
  assert.equal(withdrawn.products.usableDays,7);
  assert.deepEqual(withdrawn.products.findings,[]);

  f.receipt('one',anomalyDate,null,native);
  const missingCandidate=await review();
  assert.equal(missingCandidate.receiptState,'withdrawn');
  assert.equal(missingCandidate.products.state,'unavailable');
  assert.equal(missingCandidate.products.usableDays,7);
});

test('Kimi uses Shanghai report dates, exact native totals, and indexed account-day and peer lookups',async () => {
  using f = fixture();
  f.connect('one');
  const options = {currency:'CNY'} as const;
  f.receipt('one','2026-11-29','42',options);
  f.receipt('one','2026-11-30','92233720368547.75807',options);
  f.receipt('one','2026-12-01','7',options);
  f.receipt('one','2026-12-02','0',options);
  const report = await loadMoonshotCostEvidence(f.db,{...range,exclude:{start:'2026-12-01',end:'2026-12-02'}});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.connection,{id:'one',label:'one'});
  assert.deepEqual(report.currencies,['CNY']);
  assert.deepEqual(report.rows.map(r=>[r.date,r.amount,r.chargeStart,r.chargeEnd,r.observedAt,r.projects]),[
    ['2026-11-30','92233720368547.75807','2026-11-29T16:00:00.000Z','2026-11-30T16:00:00.000Z','2026-11-30T23:00:00.000Z',[]],
    ['2026-12-02','0','2026-12-01T16:00:00.000Z','2026-12-02T16:00:00.000Z','2026-12-02T23:00:00.000Z',[]]
  ]);
  assert.equal(report.rows[0]?.sourceRecordKey,JSON.stringify([metric,payer,'2026-11-30']));
  assert.equal(f.plans.length,1);
  assert.match(f.plans[0]!,/SEARCH m USING (?:COVERING )?INDEX moonshot_bill_observation \(connection_id=\? AND reported_date>\? AND reported_date<\?\)/);
  assert.match(f.plans[0]!,/SEARCH peer USING INDEX moonshot_bill_peer_revision \(source_record_key=\? AND observed_at>\? AND observed_at<\?\)/);
});

test('a Kimi connection accepts peer vetoes and restoration without borrowing a peer-only receipt',async () => {
  using f = fixture();
  f.connect('other','openai');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'no_connection');
  f.connect('one'); f.connect('peer');
  const read = (observedThrough=range.observedThrough) => loadMoonshotCostEvidence(f.db,{...range,observedThrough,connectionId:'one'});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'no_connection');
  assert.equal((await loadMoonshotCostEvidence(f.db,{...range,connectionId:'other'})).state,'no_connection');
  assert.equal((await loadMoonshotCostEvidence(f.db,{...range,connectionId:'unknown'})).state,'no_connection');
  f.receipt('one','2026-12-01','1.23456');
  f.receipt('peer','2026-11-30','9');
  f.receipt('peer','2026-12-01','1.23456');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
  assert.deepEqual((await read()).rows.map(r=>r.amount),['1.23456']);
  f.receipt('peer','2026-12-01','2.1');
  assert.deepEqual((await read()).rows,[]);
  const after = '2026-12-02T01:00:00.000Z';
  f.receipt('peer','2026-12-01',null,{observedAt:after});
  assert.deepEqual((await read('2026-12-02T00:59:59.999Z')).rows.map(r=>r.amount),['1.23456']);
  assert.deepEqual((await read(after)).rows,[]);
  f.receipt('one','2026-12-01','0',{observedAt:'2026-12-02T02:00:00.000Z'});
  assert.deepEqual((await read()).rows.map(r=>r.amount),['0']);
  f.receipt('one','2026-12-01',null,{observedAt:'2026-12-02T03:00:00.000Z'});
  const withdrawn = await read();
  assert.equal(withdrawn.state,'ready');
  assert.deepEqual(withdrawn.rows,[]);
  assert.deepEqual(withdrawn.currencies,['USD']);
});

test('mixed Kimi payers and regions in the requested dates withhold the report, including verified empty days',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('one','2026-11-30','3');
  f.receipt('one','2026-12-01',null,{payer:'c'.repeat(64)});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
  assert.equal((await loadMoonshotCostEvidence(f.db,{...range,exclude:{start:'2026-12-01',end:'2026-12-02'}})).state,'ready');
  f.sql.exec("DELETE FROM cost_records WHERE reported_date='2026-12-01'");
  f.receipt('one','2026-12-02','4',{currency:'CNY'});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
});

test('Kimi excludes malformed provenance, times, finance axes, and amounts outside the provider milli-unit domain',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('one','2026-12-01','0.00001');
  const read = () => loadMoonshotCostEvidence(f.db,range);
  assert.deepEqual((await read()).rows.map(r=>r.amount),['0.00001']);
  for (const change of [
    "source_ref='"+mainlandBill+"'", "billing_account_key='invalid'", "source_record_key='other'", "scope='resource'",
    "source_type='estimate'", "resource_id='account'", "billing_currency='EUR'", "mapping_version='moonshot/old'",
    "grain='month_to_date'", "metric_id='moonshot.daily_product_fee'", "completeness='partial'",
    "reported_date='2026-12-02'", "charge_period_start='2026-12-01T00:00:00.000Z'",
    "charge_period_end='2026-12-02T00:00:00.000Z'", "observed_at='2026-12-01T22:59:59.999Z'",
    "observed_at='2026-12-01T23:00:00.001Zextra'", "observed_at='2026-12-03T05:00:00.001Z'",
    "billing_period_start='2026-12-01'", "source_revision='2026-12-03T00:00:00.000Z'", "billed_cost='1'", "effective_cost='2'",
    "estimated_cost='3'", "manual_cost='4'", "contracted_cost='1'", "list_cost='5'", "focus_input_version='1.3'",
    "reported_cost=x'30'", "billing_account_key=CAST(billing_account_key AS BLOB)"
  ]) {
    f.sql.exec('SAVEPOINT invalid');
    f.sql.exec('UPDATE cost_records SET '+change);
    assert.deepEqual((await read()).rows,[],change);
    f.sql.exec('ROLLBACK TO invalid; RELEASE invalid');
  }
  for (const amount of ['1e1','-1','-0','0\n','01','0.10','1.000001','92233720368547.75808','9'.repeat(1000)]) {
    f.sql.prepare('UPDATE cost_records SET reported_cost=?').run(amount);
    assert.deepEqual((await read()).rows,[],JSON.stringify(amount));
  }
});

test('Kimi bounds the number of dated inputs before resolving payer scope and peer revisions',async () => {
  using f = fixture();
  f.connect('one');
  for (let i=0;i<513;i++) f.receipt('one','2026-12-01','12',{payer:i.toString(16).padStart(64,'0')});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'too_many');
});

test('Kimi automatically selects the evidenced organization alongside inference-only and malformed connections',async () => {
  using f = fixture();
  f.connect('inference');
  assert.deepEqual((await loadMoonshotCostEvidence(f.db,range)).connection,{id:'inference',label:'inference'});
  f.connect('organization'); f.connect('damaged'); f.connect('historic');
  f.receipt('organization','2026-12-01',null);
  f.receipt('damaged','2026-12-01','9',{payer:'plain-organization'});
  f.receipt('historic','2026-11-28','4');
  const report = await loadMoonshotCostEvidence(f.db,range);
  assert.equal(report.state,'ready');
  assert.deepEqual(report.connection,{id:'organization',label:'organization'});
  assert.deepEqual(report.rows,[]);
  assert.deepEqual(report.currencies,['USD']);
  f.receipt('historic','2026-12-02','0');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
  const named = await loadMoonshotCostEvidence(f.db,{...range,connectionId:'inference'});
  assert.deepEqual(named.connection,{id:'inference',label:'inference'});
  assert.deepEqual(named.rows,[]);
});

test('Kimi automatic discovery bounds registered connections and leaves explicit reads available',async () => {
  using f = fixture();
  for (let i=0;i<33;i++) f.connect('account-'+i);
  f.receipt('account-2','2026-12-01','5');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'too_many');
  assert.deepEqual((await loadMoonshotCostEvidence(f.db,{...range,connectionId:'account-2'})).rows.map(r=>r.amount),['5']);
});

test('only a canonical Moonshot revision can invalidate the selected credential’s same-day bill',async () => {
  using f = fixture();
  f.connect('one'); f.connect('peer');
  const day = '2026-12-01';
  const selected = async () => (await loadMoonshotCostEvidence(f.db,{...range,connectionId:'one'})).rows.map(r=>r.amount);
  f.receipt('one',day,'3.00001');
  for (const amount of ['bad','0.10','1e2','01','-0.00001','1.000001','92233720368547.75808',
    '00','0\n','0\u0000','1.','1..1','.01']) {
    f.receipt('peer',day,amount);
    assert.deepEqual(await selected(),['3.00001'],JSON.stringify(amount));
  }
  for (const amount of ['0','0.00001','9.1','92233720368547.75807']) {
    f.receipt('peer',day,amount);
    assert.deepEqual(await selected(),[],amount);
  }
  f.receipt('peer',day,null);
  assert.deepEqual(await selected(),[]);
  for (const change of [
    "observed_at='2026-12-01T23:00:00.001Zextra'","effective_cost='1'","billed_cost='0'",
    "source_revision='2026-12-01T23:00:00.000Z'","billing_period_start='2026-12-01'","service_name='model'",
    "source_type='manual'","reported_cost='1'","completeness='partial'","mapping_version='moonshot/1'"
  ]) {
    f.sql.exec('SAVEPOINT disputed');
    f.sql.exec("UPDATE cost_records SET "+change+" WHERE connection_id='peer'");
    assert.deepEqual(await selected(),['3.00001'],change);
    f.sql.exec('ROLLBACK TO disputed; RELEASE disputed');
  }
  f.sql.exec("UPDATE connections SET provider_id='openai' WHERE id='peer'");
  assert.deepEqual(await selected(),['3.00001']);
  f.sql.exec("UPDATE connections SET provider_id='moonshot' WHERE id='peer'");
  f.receipt('one',day,'2.99999',{observedAt:'2026-12-02T00:00:00.000Z'});
  assert.deepEqual(await selected(),['2.99999']);
});
