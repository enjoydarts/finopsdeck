import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { billingSubscriptionScope } from '../src/lib/server/cloudflare-cost-evidence.ts';
import { captureCloudflareNativeCycleForecast, loadCloudflareNativeCycleForecast, saveCloudflareNativeCycle } from '../src/lib/server/cloudflare-native-cycle-forecast.ts';
import { loadCloudflareClosingReview, saveCloudflareClosingReview } from '../src/lib/server/cloudflare-native-cycle-backtest.ts';

const id='cf', account='e'.repeat(32), subscriptions=['SUBSCRIPTION-A'];
const grant={generation:0,encrypted:'synthetic-encrypted'};
const start='2028-02-15T12:00:00.000Z', end='2028-03-15T12:00:00.000Z';
const issuedAt='2028-02-19T06:00:00.000Z', finished='2028-03-16T07:00:00.000Z';
const us=(amount:string)=>({amount,currency:'USD'});
const proof={state:'ready' as const,periodStart:start,periodEnd:end,subscriptionIds:subscriptions,
  opening:{through:'2028-02-16T00:00:00.000Z',amounts:[us('0.25')]}};
const oneDay=86_400_000;
const date=(instant:string,days:number)=>new Date(Date.parse(instant)+days*oneDay).toISOString();

function database(beforeWrite?:()=>void) {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const migration of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES('cf','cloudflare','Cloudflare','connected','2028-02-01',0);
    INSERT INTO credentials(connection_id,encrypted) VALUES('cf','synthetic-encrypted');`);
  const db={prepare(query:string){return {bind(...args:SQLInputValue[]){
    const statement=sql.prepare(query);
    return {first:()=>statement.get(...args) ?? null,all:()=>({results:statement.all(...args)}),
      run:()=>({meta:statement.run(...args)})};
  }};},batch(statements:{run:()=>unknown}[]){beforeWrite?.();return statements.map(statement=>statement.run());}} as unknown as D1Database;
  return {sql,db};
}

async function history(sql:DatabaseSync,anchor=start) {
  const payer=await accountKey('cloudflare',account);
  const scope=await billingSubscriptionScope(subscriptions);
  const write=sql.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,billing_account_key,observed_at,charges,subscription_scope) VALUES('cf',?,?,?,?,?)`);
  return (day:string,amount:string,at:string,adjustment=false)=>write.run(day,payer,at,
    JSON.stringify([['USD','cloudflare.daily_billed_usage_cost',amount,anchor,adjustment]]),scope);
}

test('issues once, waits for exact subday closing evidence, and scores signed corrections without mutating the forecast',async()=>{
  const {sql,db}=database();
  using connection=sql;
  const receipt=await history(connection);
  for (let index=0; index<3; index++) receipt(date(proof.opening.through,index).slice(0,10),String(index+1),issuedAt);
  await saveCloudflareNativeCycle(db,id,grant,account,proof,issuedAt);
  const issue=()=>captureCloudflareNativeCycleForecast(db,{connectionId:id,generation:0},new Date(issuedAt),grant);
  const read=(at:string)=>loadCloudflareNativeCycleForecast(db,new Date(at),id);
  assert.equal((await read(issuedAt))?.rows[0]?.forecast?.amount,'57.25');
  assert.equal(await loadCloudflareClosingReview(db,id,new Date(finished),grant),null,'reads never issue a forecast');
  await issue();
  receipt('2028-02-16','4','2028-02-20T06:00:00.000Z');
  for (let index=3; index<28; index++) {
    receipt(date(proof.opening.through,index).slice(0,10),'2',date(proof.opening.through,index+1));
  }
  await captureCloudflareNativeCycleForecast(db,{connectionId:id,generation:0},new Date('2028-02-20T06:00:00.000Z'),grant);
  assert.equal((await read('2028-03-15T11:59:59.999Z'))?.backtest,undefined);
  const closingDay=(await read(end))?.backtest;
  assert.equal(closingDay?.requiresClosingReview,false);
  assert.deepEqual(closingDay?.rows,[{currency:'USD',forecast:us('57.25'),actual:null,absoluteError:null,actualAsOf:null}]);
  const closed=await loadCloudflareClosingReview(db,id,new Date(finished),grant);
  assert.ok(closed);
  assert.equal(closed.periodEnd,end);
  assert.equal((await read(finished))?.backtest?.issuedAt,issuedAt);
  assert.equal((await read(finished))?.backtest?.requiresClosingReview,true);
  await saveCloudflareClosingReview(db,id,grant,closed,[us('1.5')],finished);
  assert.deepEqual((await read(finished))?.backtest?.rows,[{
    currency:'USD',forecast:us('57.25'),actual:us('60.75'),absoluteError:us('3.5'),actualAsOf:finished
  }]);
  await saveCloudflareNativeCycle(db,id,grant,account,{...proof,opening:{...proof.opening,amounts:[us('0.75')]}},
    '2028-02-20T06:30:00.000Z');
  assert.deepEqual((await read(finished))?.backtest?.rows,[{
    currency:'USD',forecast:us('57.25'),actual:us('61.25'),absoluteError:us('4'),actualAsOf:finished
  }]);
  receipt('2028-02-18','-0.5','2028-03-16T08:00:00.000Z',true);
  assert.deepEqual((await read('2028-03-16T08:00:00.000Z'))?.backtest?.rows,[{
    currency:'USD',forecast:us('57.25'),actual:us('57.75'),absoluteError:us('0.5'),actualAsOf:'2028-03-16T08:00:00.000Z'
  }]);
  connection.exec("UPDATE cloudflare_daily_billing_receipts SET subscription_scope=NULL WHERE charge_date='2028-02-18'");
  assert.equal((await read('2028-03-16T08:00:00.000Z'))?.backtest?.rows[0]?.actual,null);
  connection.exec("UPDATE connections SET generation=1 WHERE id='cf'");
  assert.equal(await read(finished),null);
  assert.equal(await saveCloudflareClosingReview(db,id,grant,closed,[us('100')],'2028-03-16T09:00:00.000Z'),false);
});

test('a conflicting same-timestamp receipt at commit cannot issue a native forecast',async()=>{
  let revised=false;
  const {sql,db}=database(()=>{
    if (revised) return;
    revised=true;
    sql.exec("UPDATE cloudflare_daily_billing_receipts SET charges=replace(charges,'\"2\"','\"99\"') WHERE charge_date='2028-02-17'");
  });
  using connection=sql;
  const receipt=await history(connection);
  for (let index=0; index<3; index++) receipt(date(proof.opening.through,index).slice(0,10),String(index+1),issuedAt);
  await saveCloudflareNativeCycle(db,id,grant,account,proof,issuedAt);
  await captureCloudflareNativeCycleForecast(db,{connectionId:id,generation:0},new Date(issuedAt),grant);
  assert.equal(revised,true);
  assert.equal(await loadCloudflareClosingReview(db,id,new Date(finished),grant),null);
});

test('an early receipt arriving at commit prevents issuance for the older reporting cutoff',async()=>{
  const early='2028-02-20T05:00:00.000Z';
  let post=()=>{};
  const {sql,db}=database(()=>post());
  using connection=sql;
  const receipt=await history(connection);
  for (let index=0; index<3; index++) receipt(date(proof.opening.through,index).slice(0,10),String(index+1),issuedAt);
  await saveCloudflareNativeCycle(db,id,grant,account,proof,issuedAt);
  post=()=>{receipt('2028-02-19','99',early);};
  await captureCloudflareNativeCycleForecast(db,{connectionId:id,generation:0},new Date(early),grant);
  assert.equal(await loadCloudflareClosingReview(db,id,new Date(finished),grant),null);
});

test('a midnight-aligned leap-month cycle preserves an actual zero without a fragment request',async()=>{
  const periodStart='2028-02-01T00:00:00.000Z', periodEnd='2028-03-01T00:00:00.000Z';
  const issue='2028-02-04T06:00:00.000Z';
  const {sql,db}=database();
  using connection=sql;
  const receipt=await history(connection,periodStart);
  for (let index=0; index<29; index++) {
    receipt(date(periodStart,index).slice(0,10),'0',date(periodStart,index+1));
  }
  await saveCloudflareNativeCycle(db,id,grant,account,{...proof,periodStart,periodEnd,opening:null},issue);
  await captureCloudflareNativeCycleForecast(db,{connectionId:id,generation:0},new Date(issue));
  const report=await loadCloudflareNativeCycleForecast(db,new Date(periodEnd),id);
  assert.equal(report?.backtest?.requiresClosingReview,false);
  assert.deepEqual(report?.backtest?.rows,[{
    currency:'USD',forecast:us('0'),actual:us('0'),absoluteError:us('0'),actualAsOf:periodEnd
  }]);
  assert.equal(await loadCloudflareClosingReview(db,id,new Date(periodEnd),grant),null);
});
