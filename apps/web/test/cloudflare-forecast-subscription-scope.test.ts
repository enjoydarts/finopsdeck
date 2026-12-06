import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {preparedCloudflareBillingReceiptWrites} from '../src/lib/server/cloudflare-cost-evidence.ts';
import {loadCloudflareCostForecast,loadScopedCloudflareCostForecast} from '../src/lib/server/cloudflare-cost-forecast.ts';

const periodStart='2026-12-01',periodEnd='2027-01-01';
const payer='a'.repeat(64), first='b'.repeat(64), second='c'.repeat(64);
const now=new Date('2026-12-04T08:00:00.000Z');
const chargeMetric='cloudflare.daily_billed_usage_cost';
const amount='1.000000000000000001';

function fixture() {
  const sqlite=new DatabaseSync(':memory:');
  const directory=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(directory).filter(file=>/^\d{4}.*\.sql$/.test(file)).sort()) {
    sqlite.exec(readFileSync(new URL(name,directory),'utf8'));
  }
  const db={prepare(query:string){return {bind(...args:SQLInputValue[]){
    const statement=sqlite.prepare(query);
    return {all:()=>({results:statement.all(...args)}),run:()=>statement.run(...args)};
  }};}} as unknown as D1Database;
  const connection=sqlite.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES(?,'cloudflare',?,'connected',?,0)");
  connection.run('cloud','Cloud',periodStart);
  function receipt(connectionId:string,day:number,scope:string|null,extraSecond=0) {
    const date=periodStart.slice(0,8)+String(day).padStart(2,'0');
    const observedAt=new Date(Date.parse(date)+86_400_000+extraSecond*1000).toISOString();
    sqlite.prepare(`INSERT INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges,subscription_scope) VALUES(?,?,?,?,?,?)
      ON CONFLICT(connection_id,charge_date) DO UPDATE SET observed_at=excluded.observed_at,subscription_scope=excluded.subscription_scope`)
      .run(connectionId,date,observedAt,payer,JSON.stringify([['USD',chargeMetric,amount,periodStart+'T00:00:00.000Z',false]]),scope);
  }
  const saveReceipt=sqlite.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges,subscription_scope) VALUES(?,?,?,?,?,?)`);
  function scopedReceipt(date:string, amount:string|null, options:{
    account?:string|null;scope?:string|null;at?:string;anchor?:string;adjustment?:boolean;currency?:string;connectionId?:string;
  } = {}) {
    const observedAt=options.at ?? new Date(Date.parse(date)+86_400_000).toISOString();
    const anchor=options.anchor ?? date.slice(0,7)+'-01T00:00:00.000Z';
    const charges=amount===null ? [] : [[options.currency ?? 'USD',chargeMetric,amount,anchor,options.adjustment ?? false]];
    saveReceipt.run(options.connectionId ?? 'cloud',date,observedAt,options.account===undefined ? payer : options.account,JSON.stringify(charges),
      options.scope===undefined ? first : options.scope);
  }
  return {sqlite,db,receipt,scopedReceipt,connection,[Symbol.dispose]:()=>sqlite.close()};
}

test('the Cloudflare forecast withholds unconfirmed or changing subscriptions and resumes for complete evidence',async()=>{
  using f=fixture();
  const forecast=()=>loadCloudflareCostForecast(f.db,now,periodStart,periodEnd,'cloud');
  for (const day of [1,2,3]) f.receipt('cloud',day,null);
  const legacy=await forecast();
  assert.equal(legacy.rows.length,0);
  assert.deepEqual(legacy.coverage.subscriptionScopeUnavailableCurrencies,['USD']);
  for (const day of [1,2,3]) f.receipt('cloud',day,day===2 ? second : first);
  assert.equal((await forecast()).rows.length,0);
  assert.deepEqual((await forecast()).coverage.subscriptionScopeUnavailableCurrencies,['USD']);
  f.receipt('cloud',2,first,1);
  const ready=await forecast();
  assert.equal(ready.coverage.state,'ready');
  assert.deepEqual(ready.rows[0]?.forecast,{amount:'31.000000000000000031',currency:'USD'});
  assert.ok(!ready.coverage.subscriptionScopeUnavailableCurrencies?.length);
  assert.doesNotMatch(JSON.stringify(ready),new RegExp(first));

  f.connection.run('peer','Peer',periodStart);
  f.receipt('peer',2,second,2);
  const conflicting=await forecast();
  assert.equal(conflicting.rows.length,0);
  assert.deepEqual(conflicting.coverage.subscriptionScopeUnavailableCurrencies,['USD']);
});

test('a same-time conflict invalidates the saved subscription scope without changing financial source rows',async()=>{
  using f=fixture();
  f.receipt('cloud',1,first);
  f.sqlite.exec(`UPDATE connections SET lease_token='lease' WHERE id='cloud';
    INSERT INTO connection_backfills(connection_id,next_date,end_date,status)
    VALUES('cloud','2026-12-01','2026-12-01','pending')`);
  const stamp='2026-12-02T00:00:00.000Z';
  const charges=JSON.stringify([['USD',chargeMetric,amount,periodStart+'T00:00:00.000Z',false]]);
  const result=()=>f.sqlite.prepare('SELECT charges,subscription_scope FROM cloudflare_daily_billing_receipts').get();
  async function write(scope:string,observedAt=stamp) {
    await preparedCloudflareBillingReceiptWrites(f.db,{connectionId:'cloud',historyDate:periodStart,generation:0,leaseToken:'lease'},
      {date:periodStart,account:payer,observedAt,charges,zoneCharges:null,subscriptionScope:scope})[0]!.run();
  }
  assert.equal(result()?.subscription_scope,first);
  await write(second);
  assert.equal(result()?.subscription_scope,null);
  assert.equal(result()?.charges,charges);
  await write(second);
  assert.equal(result()?.subscription_scope,null);
  await write(second,'2026-12-02T00:00:01.000Z');
  assert.equal(result()?.subscription_scope,second);
});


const scopedForecast=(db:D1Database, stamp:string)=>loadScopedCloudflareCostForecast(
  db,new Date(stamp),periodStart,periodEnd,'cloud');

test('the scoped Cloudflare subtotal reflects the same days as the calendar model at the 06:00 UTC boundary',async()=>{
  using f=fixture();
  for (const day of [1,2,3]) f.receipt('cloud',day,first);
  const early='2026-12-05T05:59:59.999Z';
  const before=await scopedForecast(f.db,early);
  assert.equal(before.coverage.expectedThrough,'2026-12-04');
  assert.deepEqual(before.rows[0]?.observedSubtotal,{amount:'3.000000000000000003',currency:'USD'});
  assert.deepEqual(before.rows[0]?.estimatedRemainder,{amount:'28.000000000000000028',currency:'USD'});

  const due=await scopedForecast(f.db,'2026-12-05T06:00:00.000Z');
  assert.equal(due.rows[0]?.modelObservedThrough,'2026-12-05');
  assert.equal(due.rows[0]?.reason,'incomplete_history');

  f.scopedReceipt('2026-12-04','0');
  const recorded=await scopedForecast(f.db,early);
  assert.equal(recorded.coverage.expectedThrough,'2026-12-05');
  assert.equal(recorded.rows[0]?.observedDays,4);
  assert.deepEqual(recorded.rows[0]?.observedSubtotal,before.rows[0]?.observedSubtotal);
  assert.deepEqual(recorded.rows[0]?.forecast,{amount:'23.25000000000000002325',currency:'USD'});
});

test('an early empty or partial replacement creates a gap instead of an implied zero',async()=>{
  using f=fixture();
  for (const day of [1,2,3]) f.receipt('cloud',day,first);
  f.scopedReceipt('2026-12-04','9');
  const early='2026-12-05T05:59:59.999Z';
  assert.equal((await scopedForecast(f.db,early)).rows[0]?.observedDays,4);

  f.scopedReceipt('2026-12-04',null,{at:'2026-12-05T01:00:00.000Z',scope:null});
  const withdrawn=await scopedForecast(f.db,early);
  assert.equal(withdrawn.coverage.expectedThrough,'2026-12-05');
  assert.equal(withdrawn.rows[0]?.reason,'incomplete_history');
  assert.deepEqual(withdrawn.rows[0]?.observedSubtotal,{amount:'3.000000000000000003',currency:'USD'});
  f.sqlite.prepare('UPDATE cloudflare_daily_billing_receipts SET charges=?, subscription_scope=? WHERE charge_date=?')
    .run(JSON.stringify([['USD',chargeMetric,null,periodStart+'T00:00:00.000Z',false]]),first,'2026-12-04');
  const partial=await scopedForecast(f.db,early);
  assert.deepEqual(partial,withdrawn);
});

test('scoped Cloudflare training excludes positive and negative adjustments from its subtotal',async()=>{
  using f=fixture();
  f.scopedReceipt('2026-12-01','2');
  f.scopedReceipt('2026-12-02','5',{adjustment:true});
  f.scopedReceipt('2026-12-03','-1');
  const result=await scopedForecast(f.db,now.toISOString());
  assert.equal(result.rows[0]?.observedDays,1);
  assert.deepEqual(result.rows[0]?.observedSubtotal,{amount:'2',currency:'USD'});
  assert.equal(result.rows[0]?.estimatedRemainder,null);
  assert.equal(result.rows[0]?.forecast,null);
});

test('scoped Cloudflare withholds a mixed cycle, missing verified payer, or changing subscription',async()=>{
  using f=fixture();
  for (const day of [1,2,3]) f.scopedReceipt(`2026-12-0${day}`,'2',{account:'unverified'});
  const forecast=()=>scopedForecast(f.db,now.toISOString());
  assert.equal((await forecast()).rows.length,0);
  for (const day of [1,2,3]) f.scopedReceipt(`2026-12-0${day}`,'2');
  assert.equal((await forecast()).rows[0]?.forecast?.amount,'62');
  f.scopedReceipt('2026-12-03','100',{anchor:'2026-11-15T00:00:00.000Z'});
  assert.equal((await forecast()).rows.length,0);
  f.scopedReceipt('2026-12-03','2',{scope:second});
  assert.equal((await forecast()).rows.length,0);
  f.scopedReceipt('2026-12-03','2',{account:'d'.repeat(64)});
  assert.equal((await forecast()).coverage.state,'ambiguous_scope');
});

test('scoped Cloudflare historical accuracy requires a current matching payer and subscription scope',async()=>{
  using f=fixture();
  for (let day=1;day<=30;day++) {
    f.scopedReceipt(`2026-11-${String(day).padStart(2,'0')}`,day===30 ? '-1' : '2');
  }
  f.sqlite.prepare(`INSERT INTO utc_forecast_samples
    (connection_id,forecast_date,currency,source,billing_account_key,captured_at,observed_days,daily_amount,month_end_amount,
      cloudflare_subscription_scope)
    VALUES('cloud','2026-11-24','USD','cloudflare_metered',?,'2026-11-24T07:00:00.000Z',23,'2','60',?)`).run(payer,first);
  const forecast=()=>scopedForecast(f.db,now.toISOString());
  assert.equal((await forecast()).coverage.lastMonthBacktests,undefined);

  f.scopedReceipt('2026-12-01','3');
  assert.deepEqual((await forecast()).coverage.lastMonthBacktests?.[0]?.actual,{amount:'57',currency:'USD'});
  f.scopedReceipt('2026-12-01','3',{scope:second});
  assert.equal((await forecast()).coverage.lastMonthBacktests,undefined);
  f.scopedReceipt('2026-12-01','3',{account:'d'.repeat(64)});
  assert.equal((await forecast()).coverage.lastMonthBacktests,undefined);
});


test('a newer Cloudflare receipt in another currency can withdraw the current scope for a previous-month score',async()=>{
  using f=fixture();
  for (let day=1;day<=30;day++) {
    f.scopedReceipt(`2026-11-${String(day).padStart(2,'0')}`,'2');
  }
  f.sqlite.prepare(`INSERT INTO utc_forecast_samples
    (connection_id,forecast_date,currency,source,billing_account_key,captured_at,observed_days,daily_amount,month_end_amount,
      cloudflare_subscription_scope)
    VALUES('cloud','2026-11-24','USD','cloudflare_metered',?,'2026-11-24T07:00:00.000Z',23,'2','60',?)`).run(payer,first);
  f.scopedReceipt('2026-12-01','3');
  f.scopedReceipt('2026-12-02','4',{currency:'EUR',scope:second});
  const future=await scopedForecast(f.db,'2026-12-02T08:00:00.000Z');
  assert.equal(future.coverage.lastMonthBacktests?.length,1);
  const forecast=()=>scopedForecast(f.db,now.toISOString());
  const changed=await forecast();
  assert.equal(changed.coverage.lastMonthBacktests,undefined);
  assert.deepEqual(changed.rows.find(row=>row.currency==='USD')?.observedSubtotal,{amount:'3',currency:'USD'});

  f.scopedReceipt('2026-12-02','4',{currency:'EUR'});
  assert.equal((await forecast()).coverage.lastMonthBacktests?.length,1);
  f.connection.run('peer','Peer',periodStart);
  f.scopedReceipt('2026-12-02','4',{connectionId:'peer',currency:'EUR',scope:second});
  assert.equal((await forecast()).coverage.lastMonthBacktests,undefined);
  f.scopedReceipt('2026-12-03',null,{scope:null});
  assert.equal((await forecast()).coverage.lastMonthBacktests,undefined);
  f.scopedReceipt('2026-12-03',null,{scope:second});
  assert.equal((await forecast()).coverage.lastMonthBacktests,undefined);

  const legacy=await loadCloudflareCostForecast(f.db,now,periodStart,periodEnd,'cloud');
  assert.equal(legacy.coverage.lastMonthBacktests?.length,1);
});
