import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, CostRecord } from '../../../packages/plugin-sdk/src/index.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { cloudflareBillingReceiptWrites, loadCloudflareCostEvidence } from '../src/lib/server/cloudflare-cost-evidence.ts';

import { cloudflareCostAnomalyDate, loadCloudflareCostAnomalies } from '../src/lib/server/cloudflare-cost-anomalies.ts';

const sourceRef = 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/';
const date = '2026-12-01';
const start = date + 'T00:00:00.000Z';
const end = '2026-12-02T00:00:00.000Z';
const window = {start:'2026-11-01',end:'2026-12-02',observedThrough:'2026-12-02T18:00:00.000Z'};
const firstReceipt = '2026-12-02T10:00:00.000Z';
const secondReceipt = '2026-12-02T12:00:00.000Z';
const job = {connectionId:'one',generation:2,leaseToken:'fixture',historyDate:date};
const metric = (product = '') => 'cloudflare.daily_' + (product ? product + '_' : '') + 'billed_usage_cost';
const charge = (product = '', amount: string|null = '0', currency = 'USD', anchor: string|null = start) =>
  [currency,metric(product),amount,anchor];
const page = (status: 'available'|'no_data'|'unavailable'): CollectionPage => ({
  observations:[],sources:[{id:'billing',status}]
});

function bill(overrides: Partial<CostRecord> = {}): CostRecord {
  return {
    connectionId:'one',sourceRecordKey:'synthetic',sourceRevision:null,sourceType:'provider_api',mappingVersion:'cloudflare/1',
    focusInputVersion:null,sourceRef,billingAccountKey:'opaque-account',billingCurrency:'USD',billingPeriodStart:start,
    billingPeriodEnd:null,chargePeriodStart:start,chargePeriodEnd:end,billedCost:'8',reportedCost:null,estimatedCost:null,
    manualCost:null,effectiveCost:null,listCost:null,contractedCost:null,serviceName:null,resourceId:null,metricId:metric('workers'),
    grain:'daily',scope:'account',completeness:'complete',observedAt:firstReceipt,...overrides
  };
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const db = {prepare: (query:string) => ({
    bind: (...params:SQLInputValue[]) => ({
      all: () => ({results:sql.prepare(query).all(...params)}),
      run: () => sql.prepare(query).run(...params)
    })
  })} as unknown as D1Database;
  const connect = (id = 'one') => sql.prepare(`INSERT INTO connections
    (id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES (?,'cloudflare',?,'connected','2026-01-01',0,2,'fixture')`).run(id,id);
  function receipt(charges: (string|boolean|null)[][] | null, options: {
    id?:string; date?:string; at?:string; account?:string|null;
  } = {}) {
    sql.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)`)
      .run(options.id ?? 'one',options.date ?? date,options.at ?? secondReceipt,
        options.account === undefined ? 'opaque-account' : options.account,charges && JSON.stringify(charges));
  }
  function beginBackfill() {
    sql.prepare("INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('one',?,?,'pending')")
      .run(date,date);
  }
  async function write(report: CollectionPage, records: CostRecord[], at: string, lease = job, emitted = records, accountId?:string) {
    const observations: CollectionPage['observations'] = report.observations.length ? report.observations : emitted.map(record => ({
      kind:'cost',metricId:record.metricId,resourceId:'account',value:record.billedCost ?? '0',unit:'money',currency:record.billingCurrency,
      source:'api',quality:'actual',coverage:'account',completeness:record.completeness,observedAt:record.observedAt
    }));
    for (const statement of await cloudflareBillingReceiptWrites(db,lease,{...report,observations},records,at,false,accountId)) await statement.run();
  }
  const read = (options: Partial<Parameters<typeof loadCloudflareCostEvidence>[1]> = {}) => loadCloudflareCostEvidence(db,{...window,...options});
  const assess = (options?: Parameters<typeof loadCloudflareCostAnomalies>[2]) =>
    loadCloudflareCostAnomalies(db,new Date(window.observedThrough),options);
  return {sql,connect,receipt,beginBackfill,write,read,assess,[Symbol.dispose]:() => sql.close()};
}

test('only the guarded historical write accepts validated daily BilledCost; current-cycle ledger records do not prove coverage', async () => {
  using f = fixture();
  f.connect();
  f.sql.exec(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    charge_period_start,charge_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('one','snapshot','cloudflare/1','provider_api','${sourceRef}','USD','${start}','${end}','100',
      '${metric()}','daily','account','complete','${secondReceipt}')`);
  assert.deepEqual((await f.read()).rows,[]);
  await f.write(page('available'),[bill()],firstReceipt);
  assert.deepEqual((await f.read()).rows,[]);
  f.beginBackfill();
  await f.write(page('available'),[bill()],firstReceipt,{...job,leaseToken:'stale'});
  assert.deepEqual((await f.read()).rows,[]);
  await f.write(page('available'),[bill(),bill({
    metricId:metric('other'),billedCost:'-2',contractedCost:'900'
  })],firstReceipt);
  const {rows} = await f.read({includeServices:true});
  assert.deepEqual(rows.map(({amount,services}) => [amount,services]),[
    ['6',[{id:metric('workers'),label:'Workers',amount:'8'}]]
  ]);
});

test('Cloudflare retains unknown charge scopes for a successful report containing only repeated charges',async()=>{
  using f = fixture();
  f.connect();
  f.beginBackfill();
  const id = 'a'.repeat(32);
  await f.write({...page('no_data'),cloudflareBillingOmissions:{billingAccountId:id,charges:[
    {metricId:metric('r2'),currency:'USD',billingPeriodStart:start,chargePeriodStart:start}
  ]}},[],secondReceipt,job,[],id);
  const saved = f.sql.prepare('SELECT billing_account_key AS payer,charges FROM cloudflare_daily_billing_receipts').get();
  assert.deepEqual({...saved},{payer:await accountKey('cloudflare',id),charges:JSON.stringify([
    ['USD',metric('r2'),null,start,null]
  ])});
  assert.deepEqual((await f.read()).rows,[]);
});

test('a successful empty historical response replaces a day with a gap, and failed reads and stale retries preserve the last receipt', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  await f.write(page('available'),[bill({billedCost:'0'})],firstReceipt);
  assert.deepEqual((await f.read()).rows.map(row=>row.amount),['0']);
  await f.write(page('unavailable'),[],secondReceipt);
  assert.deepEqual((await f.read()).rows.map(row=>row.amount),['0']);
  await f.write(page('no_data'),[],secondReceipt);
  await f.write(page('available'),[bill()],firstReceipt);
  assert.deepEqual((await f.read()).rows,[]);
  assert.deepEqual((await f.read({observedThrough:firstReceipt})).rows,[]);
});

test('a successful account-scoped empty response withdraws the older value for the same payer on another connection', async () => {
  using f = fixture();
  f.connect();
  f.connect('peer');
  f.beginBackfill();
  const accountId = '0'.repeat(31) + 'a';
  const payer = await accountKey('cloudflare',accountId);
  await f.write(page('available'),[bill({billingAccountKey:payer})],firstReceipt);
  f.sql.exec(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges) VALUES
    ('peer','${date}','${firstReceipt}','${payer}',(SELECT charges FROM cloudflare_daily_billing_receipts WHERE connection_id='one'))`);
  assert.deepEqual((await f.read({connectionId:'peer',rejectConflictingPeers:true})).rows.map(row=>row.amount),['8']);
  await f.write(page('no_data'),[],secondReceipt,job,[],accountId.toUpperCase());
  const receipt = f.sql.prepare("SELECT billing_account_key,charges FROM cloudflare_daily_billing_receipts WHERE connection_id='one'").get()!;
  assert.equal(receipt.billing_account_key,payer);
  assert.equal(receipt.charges,'[]');
  assert.deepEqual((await f.read({connectionId:'peer',rejectConflictingPeers:true})).rows,[]);
});

test('zone proof reconciles per billed bucket, preserves unattributed charges and clears a conflicting receipt at a tied time', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  const zone = 'a'.repeat(32);
  const workers = bill({billedCost:'8'});
  const d1 = bill({metricId:metric('d1'),billedCost:'-2'});
  const pageWithZones = (workerZone:string, d1Zone:string, workerResidual = '3'):CollectionPage => ({...page('available'),
    observations: [workers,d1].map((record,index) => ({
      kind:'cost',metricId:record.metricId,resourceId:'account',value:record.billedCost!,unit:'money',currency:'USD',
      source:'api',quality:'actual',coverage:'account',completeness:'complete',observedAt:record.observedAt,
      periodStart:start,periodEnd:end,costEvidence:{adjustment:index === 1,billedCost:record.billedCost!+'.0',cloudflareZoneBilledCost:{
        zones:[{id:zone,name:'zone.example',amount:index === 0 ? workerZone : d1Zone}],unattributed:index === 0 ? workerResidual : '-1'
      }}
    }))
  });
  await f.write(pageWithZones('5','-1'),[workers,d1],firstReceipt);
  const original = (await f.read({includeResources:true})).rows[0];
  assert.equal(original?.amount,'6');
  assert.deepEqual(original?.resources,[{id:'zone/'+zone,label:'zone.example',amount:'4'}]);
  await f.write(pageWithZones('7','-1','1'),[workers,d1],firstReceipt);
  const tied = (await f.read({includeResources:true})).rows[0];
  assert.equal(tied?.amount,'6');
  assert.equal(tied?.resources,undefined);
});

test('a competing payer receipt can withhold only the eligible zone partition', async () => {
  using f = fixture();
  f.connect();
  f.connect('peer');
  const zone = 'a'.repeat(32);
  const zones = JSON.stringify([['USD','2',[[zone,'edge.example','8']]]]);
  const receipt = (id:string,at:string,adjustment:boolean,account = 'opaque-account') => {
    f.receipt([[...charge('workers','10'),adjustment]],{id,at,account});
    f.sql.prepare('UPDATE cloudflare_daily_billing_receipts SET zone_charges=? WHERE connection_id=? AND charge_date=?')
      .run(zones,id,date);
  };
  const options = {connectionId:'one',includeResources:true,includeIndependentProducts:true,ordinaryZoneResourcesOnly:true};
  receipt('one',firstReceipt,false);
  receipt('peer',firstReceipt,false);
  const normal = await f.read(options);
  assert.deepEqual(normal.rows[0]?.resources,[{id:'zone/'+zone,label:'edge.example',amount:'8'}]);

  receipt('peer',secondReceipt,true);
  const conflicting = await f.read(options);
  assert.equal(conflicting.rows[0]?.resources,undefined);
  assert.equal(conflicting.rows[0]?.amount,'10');
  assert.deepEqual(conflicting.products,normal.products);
  assert.deepEqual((await f.read({...options,ordinaryZoneResourcesOnly:false})).rows[0]?.resources,normal.rows[0]?.resources);

  receipt('peer',secondReceipt,true,'different-account');
  assert.deepEqual((await f.read(options)).rows[0]?.resources,normal.rows[0]?.resources);
  f.receipt([],{id:'peer',at:secondReceipt});
  assert.equal((await f.read(options)).rows[0]?.resources,undefined);
  receipt('one','2026-12-02T13:00:00.000Z',false);
  assert.deepEqual((await f.read(options)).rows[0]?.resources,normal.rows[0]?.resources);
});

test('zone anomaly evidence excludes a negative breakdown even when it reconciles to an ordinary account total', async () => {
  using f = fixture();
  f.connect();
  f.receipt([[...charge('workers','10'),false]]);
  const zone = 'a'.repeat(32);
  for (const [amount,unattributed] of [['12','-2'],['-1','11']]) {
    const charges = JSON.stringify([['USD',unattributed,[[zone,'edge.example',amount]]]]);
    f.sql.prepare('UPDATE cloudflare_daily_billing_receipts SET zone_charges=?').run(charges);
    const signed = await f.read({includeResources:true});
    assert.deepEqual(signed.rows[0]?.resources,[{id:'zone/'+zone,label:'edge.example',amount}]);
    const ordinary = await f.read({includeResources:true,ordinaryZoneResourcesOnly:true});
    assert.equal(ordinary.rows[0]?.amount,'10');
    assert.equal(ordinary.rows[0]?.resources,undefined);
  }
});

test('the latest receipt removes stale currencies and partial or contracted-only partitions remain gaps', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  await f.write(page('available'),[bill({billingCurrency:'GBP'})],firstReceipt);
  await f.write(page('available'),[
    bill({observedAt:secondReceipt,billedCost:'0.000000000000000001'}),
    bill({observedAt:secondReceipt,metricId:metric('d1'),billingCurrency:'EUR',billedCost:null,contractedCost:'99',completeness:'partial'}),
    bill({observedAt:secondReceipt,metricId:metric('r2'),billingCurrency:'EUR',billedCost:'700',completeness:'partial'}),
  ],secondReceipt);
  const report = await f.read();
  assert.deepEqual(report.currencies,['EUR','USD']);
  assert.deepEqual(report.rows.map(({amount,currency}) => [amount,currency]),[['0.000000000000000001','USD']]);
});

test('a dropped ledger line withholds the remainder of that historical receipt', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  const first = bill({billedCost:'4'});
  await f.write(page('available'),[first],firstReceipt);
  assert.deepEqual((await f.read()).rows.map(row=>row.amount),['4']);
  const latest = bill({observedAt:secondReceipt,billedCost:'1'});
  await f.write(page('available'),[latest],secondReceipt,job,[latest,bill({metricId:metric('r2')})]);
  assert.deepEqual((await f.read()).rows,[]);
});

test('conflicting product partitions or billing anchors withhold the account total', async () => {
  using f = fixture();
  f.connect();
  f.receipt([charge(),charge('r2')],{date:'2026-11-01'});
  f.receipt([charge('r2'),charge('r2')],{date:'2026-11-02'});
  f.receipt([charge('d1','0','USD','2026-10-24T00:00:00.000Z'),
    charge('r2','0','USD','2026-11-01T00:00:00.000Z')],{date:'2026-11-03'});
  f.receipt([charge('workers','12','USD',null)],{date:'2026-11-04'});
  f.receipt([charge('workers','NaN')]);
  assert.deepEqual((await f.read()).rows,[]);
});

test('explicit selection isolates one connection, and competing accounts within it are ambiguous', async () => {
  using f = fixture();
  assert.equal((await f.read()).state,'no_connection');
  f.connect();
  f.connect('two');
  f.receipt([charge('workers','13')]);
  f.receipt([charge('workers','77')],{id:'two',account:'other'});
  assert.equal((await f.read()).state,'ambiguous_scope');
  const report = await f.read({connectionId:'one'});
  assert.deepEqual(report.rows.map(({amount,services}) => [amount,services]),[['13',undefined]]);
  f.receipt([charge()],{date:'2026-11-01',account:'other'});
  assert.equal((await f.read({connectionId:'one'})).state,'ambiguous_scope');
});

test('a receipt outside the windows, after the evaluation cutoff or in the skipped span supplies no evidence', async () => {
  using f = fixture();
  f.connect();
  f.receipt([charge()],{date:'2026-11-25',at:firstReceipt,account:'other'});
  f.receipt([charge()],{date:'2026-10-31',at:firstReceipt,account:'other'});
  f.receipt([charge()],{date:'2026-11-01',at:secondReceipt,account:'other'});
  f.receipt([charge('other','-2')],{at:firstReceipt});
  const {currencies,rows} = await f.read({observedThrough:firstReceipt,
    includeServices:true,exclude:{start:'2026-11-02',end:'2026-12-01'}});
  assert.deepEqual(currencies,['USD']);
  assert.deepEqual(rows.map(({date,amount,services}) => [date,amount,services]),[['2026-12-01','-2',[]]]);
});

test('oversized daily receipts fail closed and are replaced by a later usable report', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  await f.write(page('available'),Array.from({length:300},()=>bill()),firstReceipt);
  assert.equal((await f.read()).state,'too_many');
  await f.write(page('available'),[bill({observedAt:secondReceipt})],secondReceipt);
  assert.equal((await f.read()).state,'ready');
});

const anchor = '2026-11-15T00:00:00.000Z';
const product = (family: string, amount: string, currency = 'USD', adjustment: boolean|null = false) =>
  [...charge(family,amount,currency,anchor),adjustment];
const baseline = ['2026-11-24','2026-11-25','2026-11-26','2026-11-27','2026-11-28','2026-11-29','2026-11-30'];

test('anomaly selection requires a closed, real UTC day and room for the baseline', () => {
  const clock = new Date('2024-03-01T00:00:00.000Z');
  assert.equal(cloudflareCostAnomalyDate(undefined,clock),'2024-02-29');
  assert.equal(cloudflareCostAnomalyDate('2020-02-29',clock),'2020-02-29');
  for (const bad of ['2024-03-01','2024-03-02','2023-02-29','2024-02-30','2024-2-01','0000-01-01','',null,42]) {
    assert.equal(cloudflareCostAnomalyDate(bad,clock),null);
  }
});

test('anomalies use native currency thresholds and explicit product baselines, independent of a signed account', async () => {
  using f = fixture();
  f.connect();
  for (const date of baseline) f.receipt([product('workers','0'),product('other','25'),product('','0','EUR')],{date});
  f.receipt([product('workers','7'),product('other','-1'),product('r2','4'),product('','7','EUR')]);
  f.sql.exec("INSERT INTO cost_anomaly_thresholds VALUES ('EUR','9',5000,'fixture')");
  const report = await f.assess();
  assert.equal(report.date,date);
  assert.equal(report.sourceRef,sourceRef);
  assert.equal(report.state,'assessed');
  const [eur,usd] = report.series;
  assert.equal(eur!.assessment.kind,'normal');
  assert.equal(eur!.details.state,'unavailable');
  assert.deepEqual([usd!.assessment.reason,usd!.assessment.observed,usd!.billingPeriodStart,usd!.observedAt],
    ['excluded_adjustment','10',anchor,secondReceipt]);
  const {present,comparable,anomalous,findings} = usd!.details.products;
  assert.deepEqual([present,comparable,anomalous],[2,1,1]);
  assert.deepEqual(findings.map(row=>[row.id,row.assessment.kind,row.assessment.delta]),[[metric('workers'),'new_spend','7']]);
});

test('anchor rollover, prior signed partitions, and a replacement empty candidate leave gaps', async () => {
  using f = fixture();
  f.connect();
  for (const date of baseline) f.receipt([product('r2','2')],{date});
  f.receipt([[...charge('r2','8'),false]]);
  let item = (await f.assess()).series[0]!;
  assert.deepEqual([item.assessment.reason,item.assessment.baseline.usableDays,item.details.products.comparable],
    ['insufficient_baseline',0,0]);
  f.receipt([product('r2','9'),product('other','-3')],{date:baseline[0]});
  f.receipt([product('r2','8')]);
  item = (await f.assess()).series[0]!;
  assert.deepEqual([item.assessment.baseline.usableDays,item.details.products.comparable],[6,1]);
  f.receipt([]);
  assert.equal((await f.assess()).series[0]!.assessment.reason,'missing_candidate');
  assert.equal((await f.assess({date:'2026-11-30'})).series[0]!.assessment.observed,'2');
  f.receipt([product('r2','9')],{at:'2026-12-03T01:00:00.000Z'});
  assert.equal((await f.assess()).series[0]!.assessment.reason,'missing_candidate');
});

test('anomaly reports withhold ambiguous scopes and excessive currencies', async () => {
  using f = fixture();
  assert.equal((await f.assess()).state,'no_connection');
  f.connect(); f.connect('two');
  f.receipt([product('r2','2')]);
  assert.equal((await f.assess()).state,'ambiguous_scope');
  assert.equal((await f.assess({connectionId:'one'})).series[0]?.assessment.observed,'2');
  f.receipt([product('r2','2')],{date:baseline[0],account:'other'});
  assert.equal((await f.assess({connectionId:'one'})).state,'ambiguous_scope');
  f.receipt([],{date:baseline[0]});
  f.receipt(Intl.supportedValuesOf('currency').slice(0,17).map(code=>product('r2','1',code)));
  assert.equal((await f.assess({connectionId:'one'})).state,'too_many');
});

test('malformed anchors and amounts in dated receipts cannot crash or supply evidence', async () => {
  using f = fixture();
  f.connect();
  const malformed = [charge('r2','0','USD','1'),charge('r2','0','USD','2026-02-31T00:00:00.000Z'),
    product('r2','1'.repeat(514)),product('r2','1e4'),product('r2','+1'),charge('r2','1','USD',null),product('r2','')];
  for (const [index,bad] of malformed.entries()) f.receipt([bad],{date:baseline[index]});
  f.receipt([product('r2','8')]);
  assert.equal((await f.assess()).series[0]?.assessment.baseline.usableDays,0);
});

test('reported products are numerically ranked and truncated while preserving coverage counts', async () => {
  using f = fixture();
  f.connect();
  const names = ['workers','d1','r2','kv','workers_ai','vectorize','images','stream'];
  for (const date of baseline) f.receipt(names.map(name=>product(name,'1')),{date});
  f.receipt(names.map((name,i)=>product(name,['10','92','35','21','5','11','4','10'][i]!)));
  const {products} = (await f.assess()).series[0]!.details;
  assert.deepEqual([products.present,products.comparable,products.anomalous],[8,8,8]);
  assert.deepEqual(products.findings.map(row=>row.label),['D1','R2','Workers KV','Vectorize','Stream']);
});

test('more than 64 candidate products keep each native account assessment', async () => {
  using f = fixture();
  f.connect();
  const names = ['workers','d1','r2','kv','workers_ai','vectorize','images','stream'];
  const currencies = Intl.supportedValuesOf('currency').slice(0,9);
  for (const day of [...baseline,date]) f.receipt(currencies.flatMap(code =>
    names.map(name => product(name,day === date ? '3' : '1',code))),{date:day});
  const report = await f.assess();
  assert.equal(report.series.length,9);
  for (const series of report.series) {
    assert.equal(series.assessment.kind,'spike');
    assert.equal(series.details.state,'too_many');
  }
});

test('a large serialized product report falls back to account-only output within 64 KiB', async () => {
  using f = fixture();
  f.connect();
  const names = ['workers','d1','r2','kv','images'];
  const currencies = Intl.supportedValuesOf('currency').slice(0,12);
  for (const day of [...baseline,date]) f.receipt(currencies.flatMap(code => names.map(name =>
    product(name,(day === date ? '3' : '1') + '1'.repeat(179),code))),{date:day});
  const report = await f.assess();
  assert.equal(report.series.length,12);
  assert.ok(report.series.every(series => series.details.state === 'too_many' && series.assessment.kind === 'spike'));
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 64 * 1024);
});

test('an oversized saved connection cannot exceed the serialized account report bound', async () => {
  using f = fixture();
  f.connect();
  f.receipt([product('r2','9')]);
  f.sql.prepare("UPDATE connections SET label = ? WHERE id = 'one'").run('界'.repeat(22_000));
  const report = await f.assess();
  assert.equal(report.state,'too_many');
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 64 * 1024);
});

test('legacy and unverified charges retain financial amounts and timestamps while a fresh import can prove comparability', async () => {
  using f = fixture();
  f.connect();
  for (const date of baseline) f.receipt([charge('r2','0','USD',anchor)],{date});
  f.receipt([charge('r2','8','USD',anchor)],{at:firstReceipt});
  let item = (await f.assess()).series[0]!;
  assert.deepEqual([item.receiptState,item.assessment.kind,item.assessment.observed,item.assessment.baseline.usableDays,
    item.observedAt,item.billingPeriodStart,item.details.products.comparable],['unverified','unavailable','8',0,firstReceipt,anchor,0]);
  assert.equal((await f.read()).rows.at(-1)?.amount,'8');
  f.receipt([product('r2','8')]);
  item = (await f.assess()).series[0]!;
  assert.deepEqual([item.receiptState,item.assessment.reason,item.assessment.baseline.usableDays],['comparable','insufficient_baseline',0]);
  f.receipt([charge('r2','-1','USD',anchor)]);
  assert.equal((await f.assess()).series[0]?.receiptState,'adjustment');
  f.receipt([]);
  assert.equal((await f.assess()).series[0]?.receiptState,'missing');
});

test('a positive adjusted bucket withholds its account while an independently verified product can show new spend', async () => {
  using f = fixture();
  f.connect();
  for (const date of baseline) f.receipt([product('r2','0'),product('workers','0'),product('d1','0')],{date});
  f.receipt([product('workers','12','USD',true),product('r2','2'),product('d1','3','USD',null)]);
  const item = (await f.assess()).series[0]!;
  assert.deepEqual([item.receiptState,item.assessment.reason,item.assessment.observed],
    ['adjustment','excluded_adjustment','17']);
  assert.deepEqual(item.details.products.findings.map(row=>row.label),['R2']);
  assert.equal(item.details.products.comparable,1);
  f.receipt([product('workers','12','USD',null),product('r2','2')]);
  const unverified = (await f.assess()).series[0]!;
  assert.deepEqual([unverified.receiptState,unverified.assessment.observed,unverified.assessment.reason],['unverified','14','missing_candidate']);
  assert.deepEqual(unverified.details.products.findings.map(row=>row.label),['R2']);
});

test('writes adjustment evidence by exact metric and currency, leaving missing, duplicate and malformed flags unknown', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  function point(family: string, currency: string, adjustment?: boolean): CollectionPage['observations'][number] {
    return {metricId:metric(family),currency,kind:'cost',resourceId:'account',value:'8',unit:'money',source:'api',
      quality:'actual',coverage:'account',completeness:'complete',periodStart:start,periodEnd:end,observedAt:firstReceipt,costEvidence:{adjustment}};
  }
  const records = [bill(),bill({billingCurrency:'EUR'}),bill({metricId:metric('d1')}),bill({metricId:metric('kv')}),
    bill({metricId:metric('images')}),bill({metricId:metric('r2')})];
  const observations = [point('workers','EUR',false),point('workers','USD',true),point('d1','USD',false),
    point('d1','USD',false),point('images','USD'),point('r2','USD','false' as unknown as boolean)];
  await f.write({...page('available'),observations},records,firstReceipt);
  const {rows} = await f.read();
  assert.deepEqual(rows.map(row=>[row.currency,row.amount]),[['EUR','8'],['USD','40']]);
  const raw = f.sql.prepare("SELECT charges FROM cloudflare_daily_billing_receipts WHERE connection_id = 'one'").get()!;
  assert.deepEqual(JSON.parse(String(raw.charges)).map((line: unknown[])=>line[4]),[true,false,null,null,null,null]);
  const [eur,usd] = (await f.assess()).series;
  assert.deepEqual([eur?.receiptState,usd?.receiptState],['comparable','adjustment']);
});

test('adjustment proof from a different day, receipt or incomplete account reading cannot qualify a dated charge', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  const point: CollectionPage['observations'][number] = {metricId:metric('workers'),currency:'USD',kind:'cost',resourceId:'account',
    value:'8',unit:'money',source:'api',quality:'actual',coverage:'account',completeness:'complete',
    periodStart:start,periodEnd:end,observedAt:firstReceipt,costEvidence:{adjustment:false}};
  const different = [{periodStart:end},{periodEnd:start},{observedAt:secondReceipt},{completeness:'partial'},
    {quality:'estimated'},{coverage:'resource'},{source:'fixture'},{resourceId:'wrong-account-resource'}] satisfies Partial<typeof point>[];
  const currencies = ['EUR','USD','GBP','JPY','CAD','AUD','CHF','PLN'];
  await f.write({...page('available'),observations:different.map((change,index)=>({...point,...change,currency:currencies[index]}))},
    currencies.map((currency,i)=>bill({billingCurrency:currency,billedCost:i === 2 ? '-3' : '8'})),firstReceipt);
  const series = (await f.assess()).series;
  assert.equal(series.find(row=>row.assessment.currency === 'GBP')?.assessment.observed,'-3');
  assert.equal(series.filter(row=>row.receiptState === 'unverified').length,7);
  assert.equal(series.find(row=>row.assessment.currency === 'GBP')?.receiptState,'adjustment');
  const raw = f.sql.prepare("SELECT charges FROM cloudflare_daily_billing_receipts WHERE connection_id = 'one'").get()!;
  assert.ok(JSON.parse(String(raw.charges)).every((tuple: unknown[])=>tuple[4] === null));
});

test('adjustment metadata cannot displace financial evidence that fitted the existing receipt limit', async () => {
  using f = fixture();
  f.connect();
  f.beginBackfill();
  const currencies = Intl.supportedValuesOf('currency');
  const records: CostRecord[] = [];
  const legacy = [];
  for (const code of currencies) {
    const row = charge('workers','7'.repeat(105),code);
    if (Buffer.byteLength(JSON.stringify([...legacy,row])) > 16384) break;
    legacy.push(row);
    records.push(bill({billingCurrency:code,billedCost:'7'.repeat(105)}));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(legacy.map(row=>[...row,false]))) > 16384);
  await f.write(page('available'),records,firstReceipt);
  const evidence = await f.read();
  assert.equal(evidence.state,'ready');
  assert.equal(evidence.rows.length,records.length);
  assert.ok(evidence.rows.every(row=>row.receiptState === 'unverified' && row.amount === '7'.repeat(105)));
});

test('an independently complete product amount does not fill a partial account partition',async()=>{
  using f = fixture();
  f.connect();
  f.beginBackfill();
  const r2 = bill({metricId:metric('r2'),billingPeriodStart:'2026-11-24T00:00:00.000Z',billedCost:'12',completeness:'partial'});
  const workers = bill({billedCost:'8.1250000000000000001',completeness:'partial'});
  const records = [workers,r2];
  const observations:CollectionPage['observations'] = records.map((record,index)=>({
    metricId:record.metricId,currency:record.billingCurrency,kind:'cost',resourceId:'account',
    value:record.billedCost!,unit:'money',source:'api',quality:'actual',coverage:'account',completeness:'partial',
    periodStart:start,periodEnd:end,observedAt:firstReceipt,
    costEvidence:{adjustment:index === 1,billedCost:record.billedCost!,productBilledCostComplete:true}
  }));
  await f.write({...page('available'),observations},records,firstReceipt);
  const raw = f.sql.prepare("SELECT charges FROM cloudflare_daily_billing_receipts WHERE connection_id='one'").get()!;
  assert.deepEqual(JSON.parse(String(raw.charges)),[
    ['USD',workers.metricId,null,start,false,workers.billedCost],['USD',r2.metricId,null,r2.billingPeriodStart,true,r2.billedCost]
  ]);
  const evidence = await f.read({connectionId:'one',includeIndependentProducts:true});
  assert.deepEqual(evidence.rows,[]);
  assert.deepEqual(evidence.products.map(({id,amount,billingPeriodStart})=>[id,amount,billingPeriodStart]),[
    [workers.metricId,workers.billedCost,start],[r2.metricId,null,r2.billingPeriodStart]
  ]);
});

test('oversized supplemental product evidence preserves adjustment provenance in the existing receipt format',async()=>{
  using f = fixture();
  f.connect();
  f.beginBackfill();
  const largeAmount = '9'.repeat(235);
  const records = [bill(),...Intl.supportedValuesOf('currency').filter(code=>code !== 'USD').slice(0,60)
    .map(billingCurrency=>bill({billingCurrency,billedCost:largeAmount,completeness:'partial'}))];
  const observations:CollectionPage['observations'] = records.map(record=>({
    metricId:record.metricId,currency:record.billingCurrency,kind:'cost',resourceId:'account',value:record.billedCost!,
    unit:'money',source:'api',quality:'actual',coverage:'account',completeness:record.completeness,
    periodStart:start,periodEnd:end,observedAt:firstReceipt,
    costEvidence:{adjustment:false,billedCost:record.billedCost!,
      ...(record.completeness === 'partial' ? {productBilledCostComplete:true as const} : {})}
  }));
  await f.write({...page('available'),observations},records,firstReceipt);
  const raw = f.sql.prepare("SELECT charges FROM cloudflare_daily_billing_receipts WHERE connection_id='one'").get()!;
  const charges = JSON.parse(String(raw.charges)) as unknown[][];
  assert.deepEqual(charges[0],['USD',metric('workers'),'8',start,false]);
  assert.ok(charges.every(line=>line.length === 5));
  const {rows} = await f.read();
  assert.deepEqual(rows.map(row=>[row.currency,row.receiptState]),[['USD','comparable']]);
});
