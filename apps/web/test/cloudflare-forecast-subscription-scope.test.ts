import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {preparedCloudflareBillingReceiptWrites} from '../src/lib/server/cloudflare-cost-evidence.ts';
import {loadCloudflareCostForecast} from '../src/lib/server/cloudflare-cost-forecast.ts';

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
  return {sqlite,db,receipt,connection,[Symbol.dispose]:()=>sqlite.close()};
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
