import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadCloudflareCostAnomalies, loadCloudflareCostIncidentAssessment } from '../src/lib/server/cloudflare-cost-anomalies.ts';
import * as cloudflareEvidence from '../src/lib/server/cloudflare-cost-evidence.ts';
import type { CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';

const anchor = '2026-11-01T00:00:00.000Z';
const candidate = '2026-11-15';
const cutoff = '2026-11-16T12:00:00.000Z';
const baseline = Array.from({length:7},(_,i) => `2026-11-${String(i+8).padStart(2,'0')}`);
const workers = 'cloudflare.daily_workers_billed_usage_cost';
const pending:CostAnomalyPending = {
  connectionId:'selected',provider:'cloudflare',date:candidate,metricId:'cloudflare.daily_billed_usage_cost',currency:'USD',
  generation:0,token:'test-marker',observedThrough:cutoff,billingAccountKey:'payer',
  sourceRecordKey:JSON.stringify([candidate,'USD',cutoff])
};
type Zone = [id:string,label:string,amount:string];
const id = (i:number) => i.toString(16).padStart(32,'0');
const zone = (i:number,amount:string,label = `zone-${i}`):Zone => [id(i),label,amount];

function partition(zones:Zone[], options: {currency?:string;unattributed?:string;anchor?:string;adjustment?:boolean|null} = {}) {
  const {currency = 'USD',unattributed = '0',anchor:period = anchor,adjustment = false} = options;
  const total = zones.reduce((sum,row)=>sum + BigInt(row[2]),BigInt(unattributed));
  return {charge:[currency,workers,String(total),period,adjustment],zones:[currency,unattributed,zones]};
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const db = {prepare:(query:string)=>({bind:(...params:SQLInputValue[])=>({all:()=>({results:sql.prepare(query).all(...params)})})})} as unknown as D1Database;
  const connect = (name:string) => sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'cloudflare',?,'connected',?,0)`).run(name,name,anchor);
  connect('selected');
  function receipt(date:string,partitions:ReturnType<typeof partition>[], options: {connection?:string;at?:string;payer?:string;zoneProof?:unknown} = {}) {
    const zones = options.zoneProof === undefined ? partitions.map(p=>p.zones) : options.zoneProof;
    sql.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges,zone_charges) VALUES (?,?,?,?,?,?)`)
      .run(options.connection ?? 'selected',date,options.at ?? cutoff,options.payer ?? 'payer',
        JSON.stringify(partitions.map(p=>p.charge)),zones === null ? null : JSON.stringify(zones));
  }
  const report = () => loadCloudflareCostAnomalies(db,new Date(cutoff),{connectionId:'selected',date:candidate});
  const scheduled = () => loadCloudflareCostIncidentAssessment(db,pending);
  return {sql,connect,receipt,report,scheduled,[Symbol.dispose]:()=>sql.close()};
}

test('compares explicit amounts by zone ID, counts all findings and ranks five using numeric delta then ID', async () => {
  using f = fixture();
  for (const date of baseline) f.receipt(date,[partition(Array.from({length:6},(_,i)=>zone(i,'0','old name')))]);
  f.receipt(candidate,[partition([zone(8,'100'),zone(5,'3'),zone(4,'3'),zone(3,'3'),zone(2,'3'),zone(1,'11'),zone(0,'2')],{unattributed:'789'})]);
  const {zones} = (await f.report()).series[0]!;
  assert.ok(zones);
  assert.deepEqual([zones.state,zones.present,zones.comparable,zones.anomalous],['ready',7,6,6]);
  assert.deepEqual(zones.findings.map(({id,label,assessment:a})=>[id,label,a.kind,a.expected,a.delta,a.baseline.usableDays]),
    [1,2,3,4,5].map(i=>['zone/'+id(i),`zone-${i}`,'new_spend','0',i === 1 ? '11' : '3',7]));
});

test('an absent zone, mixed anchor, adjusted or unverified receipt, incomplete partition and different currency leave baseline gaps', async () => {
  using f = fixture();
  for (const date of baseline) f.receipt(date,[partition([zone(0,'0')])]);
  f.receipt(candidate,[partition([zone(0,'5')])]);
  const excluded = [partition([],{unattributed:'1'}),partition([zone(0,'0')],{anchor:'2026-10-01T00:00:00.000Z'}),
    partition([zone(0,'0')],{adjustment:true}),partition([zone(0,'0')],{adjustment:null}),partition([zone(0,'0')],{currency:'EUR'})];
  for (const day of excluded) {
    f.receipt(baseline[0]!,[day]);
    const usd = (await f.report()).series.find(s=>s.assessment.currency === 'USD')!;
    assert.ok(usd.zones);
    assert.deepEqual([usd.zones.state,usd.zones.present,usd.zones.comparable,usd.zones.anomalous],['ready',1,0,0]);
  }
  for (const zoneProof of [null,[['USD','9',[zone(0,'0')]]]]) {
    f.receipt(baseline[0]!,[partition([zone(0,'0')])],{zoneProof});
    assert.equal((await f.report()).series[0]!.zones.comparable,0);
  }
  f.receipt(baseline[0]!,[partition([zone(0,'0')])],{payer:'changed'});
  assert.equal((await f.report()).state,'ambiguous_scope');
});

test('only verified candidate partitions expose zones and empty reconciled partitions yield zero candidate IDs', async () => {
  using f = fixture();
  const receipt = partition([zone(0,'2')]);
  for (const adjustment of [true,null]) {
    f.receipt(candidate,[partition([zone(0,'2')],{adjustment})]);
    assert.deepEqual((await f.report()).series[0]!.zones,{state:'unavailable',present:0,comparable:0,anomalous:0,findings:[]});
  }
  for (const zoneProof of [null,[['USD','1',[zone(0,'2')]]]]) {
    f.receipt(candidate,[receipt],{zoneProof});
    assert.equal((await f.report()).series[0]!.zones.state,'unavailable');
  }
  for (const bad of [partition([zone(0,'-1'),zone(1,'3')]),partition([zone(1,'3')],{unattributed:'-1'})]) {
    f.receipt(candidate,[bad]);
    const row = (await f.report()).series[0]!;
    assert.deepEqual([row.receiptState,row.assessment.observed,row.zones.state],['comparable','2','unavailable']);
  }
  f.receipt(candidate,[partition([],{unattributed:'2'})]);
  assert.deepEqual((await f.report()).series[0]!.zones,{state:'ready',present:0,comparable:0,anomalous:0,findings:[]});
});

test('same-payer conflicting peer adjustment or zone evidence withholds only zone samples in the affected currency', async () => {
  using f = fixture();
  f.connect('peer');
  const currencies = ['EUR','USD'];
  for (const date of baseline) f.receipt(date,currencies.map(currency=>partition([zone(0,'0')],{currency})));
  const current = currencies.map(currency=>partition([zone(0,'3')],{currency}));
  f.receipt(candidate,current);
  for (const adjustment of [true,null]) {
    f.receipt(candidate,[current[0]!,partition([zone(0,'3')],{adjustment})],{connection:'peer'});
    const [eur,usd] = (await f.report()).series;
    assert.equal(eur!.zones?.anomalous,1);
    assert.deepEqual([usd!.assessment.kind,usd!.details.products.anomalous,usd!.zones.state],['new_spend',1,'unavailable']);
  }
  f.receipt(candidate,[current[0]!,partition([zone(1,'3')])],{connection:'peer'});
  assert.equal((await f.report()).series[1]!.zones.state,'unavailable');
  f.receipt(candidate,current,{connection:'peer'});
  f.receipt(baseline[0]!,[partition([zone(0,'0')],{currency:'EUR'}),partition([zone(0,'0')],{adjustment:true})],{connection:'peer'});
  const [eur,usd] = (await f.report()).series;
  assert.equal(eur!.zones.anomalous,1);
  assert.deepEqual([usd!.zones.state,usd!.zones.comparable,usd!.assessment.baseline.usableDays],['ready',0,7]);
});

test('the 64-zone limit counts candidate IDs per native currency and preserves account and product assessments', async () => {
  using f = fixture();
  const currencies = ['EUR','USD'];
  const series = (count:number,amount:string) => Array.from({length:count},(_,i)=>zone(i,amount));
  for (const date of baseline) f.receipt(date,currencies.map(currency=>partition(series(33,'0'),{currency})));
  f.receipt(candidate,currencies.map(currency=>partition(series(32,'2'),{currency})));
  assert.deepEqual((await f.report()).series.map(row=>row.zones?.comparable),[32,32]);
  f.receipt(candidate,currencies.map(currency=>partition(series(currency === 'USD' ? 33 : 32,'2'),{currency})));
  for (const row of (await f.report()).series) {
    assert.deepEqual([row.zones.state,row.assessment.kind,row.details.products.anomalous],['too_many','new_spend',1]);
  }
});

test('serialized zone overflow drops zone detail before account or product findings', async () => {
  using f = fixture();
  const currencies = Intl.supportedValuesOf('currency').slice(0,10);
  for (const date of [...baseline,candidate]) {
    const amount = (date === candidate ? '3' : '1').repeat(190);
    f.receipt(date,currencies.map(currency=>partition(Array.from({length:5},(_,i)=>zone(i,amount)),{currency})));
  }
  const report = await f.report();
  assert.equal(report.series.length,10);
  for (const row of report.series) assert.deepEqual([row.zones?.state,row.assessment.kind,row.details.products.anomalous],['too_many','spike',1]);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 64 * 1024);
});

test('scheduled review retains normal evidence for recovery, explicit zero and only the receipt days used', async () => {
  using f = fixture();
  f.receipt('2026-11-07',[partition([zone(9,'0')])]);
  for (const date of baseline) f.receipt(date,[partition([zone(0,'4'),zone(1,'0')])]);
  f.receipt(candidate,[partition([zone(0,'0'),zone(1,'40','renamed.example'),zone(9,'100')])]);
  const reviewed = await f.scheduled();
  assert.deepEqual(reviewed?.zones?.assessments.map(({id:zoneId,label,billingPeriodStart,assessment})=>
    [zoneId,label,billingPeriodStart,assessment.kind,assessment.observed]),[
    ['zone/'+id(0),'zone-0',anchor,'normal','0'],
    ['zone/'+id(1),'renamed.example',anchor,'new_spend','40']
  ]);
  assert.deepEqual(reviewed?.zones?.receiptDays,[...baseline,candidate].map(date=>({date,observedAt:cutoff})));
  assert.deepEqual(reviewed?.zones?.assessments.map(zone=>zone.previousObservedAt),[cutoff,cutoff]);
  assert.deepEqual(reviewed?.zones?.assessments.map(zone=>zone.receiptDates),Array(2).fill([...baseline,candidate]));

  f.receipt('2026-11-07',[partition([zone(0,'4'),zone(1,'0')])]);
  f.receipt(baseline.at(-1)!,[partition([zone(1,'0')])]);
  assert.deepEqual((await f.scheduled())?.zones?.assessments.map(zone=>zone.previousObservedAt),[null,cutoff]);

  f.receipt(candidate,[partition([zone(0,'0'),zone(1,'40')],{adjustment:true})]);
  assert.equal((await f.scheduled())?.zones,undefined);
});

test('scheduled review respects the shared candidate cap across currencies without discarding other evidence', async () => {
  using f = fixture();
  const series = (count:number,amount:string) => Array.from({length:count},(_,i)=>zone(i,amount));
  for (const date of baseline) f.receipt(date,[partition(series(32,'0')),partition(series(33,'0'),{currency:'EUR'})]);
  f.receipt(candidate,[partition(series(32,'2')),partition(series(33,'2'),{currency:'EUR'})]);
  const scored = await f.scheduled();
  assert.equal(scored?.account.kind,'new_spend');
  assert.equal(scored?.products.length,1);
  assert.equal(scored?.zones,undefined);
});

test('zone write guard rejects a withdrawn receipt or currency-specific peer conflict during an assessment', () => {
  using f = fixture();
  f.connect('peer');
  const usd = partition([zone(0,'3')]);
  const eur = partition([zone(1,'5')],{currency:'EUR'});
  const revision = '2026-11-16T12:01:00.000Z';
  f.receipt(candidate,[usd,eur]);
  const proof = JSON.stringify([{date:candidate,observedAt:cutoff}]);
  const valid = (currency = 'USD') => f.sql.prepare(`WITH pending AS (
    SELECT 'selected' AS connection_id,'payer' AS pending_billing_account_key,?1 AS currency)
    SELECT NOT EXISTS (${cloudflareEvidence.invalidCloudflareZoneReceiptDays('?2')}) AS valid`)
    .get(currency,proof)?.valid;
  assert.equal(valid(),1);
  f.receipt(candidate,[partition([zone(0,'3','renamed.example')]),eur],{connection:'peer',at:revision});
  assert.equal(valid(),1);
  f.receipt(candidate,[partition([zone(0,'3')],{adjustment:true}),eur],{connection:'peer',at:revision});
  assert.equal(valid(),0);
  assert.equal(valid('EUR'),1);
  f.receipt(candidate,[partition([zone(9,'3')]),eur],{connection:'peer',at:revision});
  assert.equal(valid(),0);
  f.receipt(candidate,[usd,eur],{connection:'peer',at:revision});
  f.receipt(candidate,[usd,eur],{zoneProof:null});
  assert.equal(valid(),0);
  f.receipt(candidate,[usd,eur],{at:revision});
  assert.equal(valid(),0);
});
