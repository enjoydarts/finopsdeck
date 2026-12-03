import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, CostRecord } from '../../../packages/plugin-sdk/src/index.ts';
import { cloudflareBillingReceiptWrites, loadCloudflareCostEvidence } from '../src/lib/server/cloudflare-cost-evidence.ts';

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
  function receipt(charges: (string|null)[][] | null, options: {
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
  async function write(report: CollectionPage, records: CostRecord[], at: string, lease = job, emitted = records) {
    const observations: CollectionPage['observations'] = emitted.map(record => ({
      kind:'cost',metricId:record.metricId,resourceId:'account',value:record.billedCost ?? '0',unit:'money',
      source:'api',quality:'actual',coverage:'account',completeness:record.completeness,observedAt:record.observedAt
    }));
    for (const statement of cloudflareBillingReceiptWrites(db,lease,{...report,observations},records,at)) await statement.run();
  }
  const read = (options: Partial<Parameters<typeof loadCloudflareCostEvidence>[1]> = {}) => loadCloudflareCostEvidence(db,{...window,...options});
  return {sql,connect,receipt,beginBackfill,write,read,[Symbol.dispose]:() => sql.close()};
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
