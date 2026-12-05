import assert from 'node:assert/strict';
import { readdirSync,readFileSync } from 'node:fs';
import { DatabaseSync,type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CostRecord } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { captureOciForecast } from '../src/lib/server/oci-forecast-samples.ts';

const issuance='2028-02-06T08:00:00.000Z';
const job={connectionId:'one',generation:1,observedAt:issuance};
const midnight=(date:number)=>'2028-02-'+String(date).padStart(2,'0')+'T00:00:00.000Z';

async function fixture() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token) VALUES ('one','oci','OCI','partial','2028-01-01',0,1,'lease')");
  let beforeWrite:(()=>void)|undefined;
  const db={prepare(query:string){return {bind(...params:SQLInputValue[]){return {
    run:()=>sql.prepare(query).run(...params),
    first:()=>sql.prepare(query).get(...params),
    all:()=>({results:sql.prepare(query).all(...params)})
  };}};},batch(statements:{run:()=>unknown}[]) {
    beforeWrite?.();
    return statements.map(statement=>statement.run());
  }} as unknown as D1Database;
  let latest:CostRecord[]=[];
  for (const day of [1,2,3]) {
    const observedAt=day===3 ? issuance : midnight(day+3);
    latest=await mapCostRecords('oci','one',['USD','JPY'].map(currency=>({
      metricId:'oci.daily_cost',resourceId:'account',kind:'cost',unit:'money',currency,value:currency==='USD' ? String(-day) : '0',
      observedAt,periodStart:midnight(day),periodEnd:midnight(day+1),source:'api',quality:'actual',coverage:'account',
      completeness:'complete',costEvidence:{billingAccountId:'ocid1.tenancy.oc1..'+'a'.repeat(60)}
    })));
    for(const write of costRecordWrites(db,{...job,leaseToken:'lease'},latest)) await write.run();
  }
  return {sql,db,latest,race(fn:()=>void){beforeWrite=fn;},stored:()=>sql.prepare('SELECT currency,forecast_date,observed_days,daily_amount,month_end_amount FROM utc_forecast_samples ORDER BY currency').all().map(row=>({...row})),
    [Symbol.dispose]:()=>sql.close()};
}

test('OCI issues once per original currency from three mature days including an account-only fallback',async()=>{
  using f=await fixture();
  await captureOciForecast(f.db,job,f.latest,()=>issuance);
  const expected=[
    {currency:'JPY',forecast_date:'2028-02-06',observed_days:3,daily_amount:'0',month_end_amount:'0'},
    {currency:'USD',forecast_date:'2028-02-06',observed_days:3,daily_amount:'-2',month_end_amount:'-58'}
  ];
  assert.deepEqual(f.stored(),expected);
  f.sql.exec("UPDATE cost_records SET reported_cost='400' WHERE billing_currency='USD' AND charge_period_start='2028-02-01T00:00:00.000Z'");
  await captureOciForecast(f.db,job,f.latest,()=>issuance);
  assert.deepEqual(f.stored(),expected);
});

test('OCI requires a normal live collection with the exact committed mature Cost Analysis receipt',async()=>{
  using f=await fixture();
  const records=f.latest.filter(r=>r.billingCurrency==='USD');
  for (const invalid of [{sourceRef:'other'}, {reportedCost:'0'}, {sourceRecordKey:'other'}, {sourceRevision:issuance},
    {billingAccountKey:'c'.repeat(64)}, {observedAt:midnight(5)}, {chargePeriodStart:midnight(2)}]) {
    await captureOciForecast(f.db,job,records.map(r=>({...r,...invalid})),()=>issuance);
  }
  await captureOciForecast(f.db,{...job,historyDate:'2028-02-03'},records,()=>issuance);
  await captureOciForecast(f.db,{...job,generation:2},records,()=>issuance);
  let ticks=0;
  await captureOciForecast(f.db,job,records,()=>ticks++===0 ? issuance : midnight(7));
  assert.deepEqual(f.stored(),[]);
});

test('a missing baseline day withholds only that currency, and a later regular collection can issue it',async()=>{
  using f=await fixture();
  const dayOne="billing_currency='USD' AND charge_period_start='2028-02-01T00:00:00.000Z'";
  f.sql.exec("UPDATE cost_records SET completeness='partial' WHERE "+dayOne);
  await captureOciForecast(f.db,job,f.latest,()=>issuance);
  assert.deepEqual(f.stored().map(row=>row.currency),['JPY']);
  f.sql.exec("UPDATE cost_records SET completeness='complete' WHERE "+dayOne);
  await captureOciForecast(f.db,job,f.latest,()=>issuance);
  assert.deepEqual(f.stored().map(row=>row.currency),['JPY','USD']);
});

test('OCI checks every training receipt, currency, and tenancy again inside the issuing transaction',async()=>{
  const old="charge_period_start='2028-02-01T00:00:00.000Z'";
  const usd=old+" AND billing_currency='USD'";
  const tied=`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    SELECT connection_id,'tied-account',mapping_version,source_type,source_ref,billing_account_key,billing_currency,
      charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at FROM cost_records WHERE `+usd;
  for(const mutation of [
    "UPDATE cost_records SET reported_cost='22' WHERE "+usd,
    "UPDATE cost_records SET observed_at='2028-02-06T08:00:01.000Z' WHERE "+usd,
    "UPDATE cost_records SET source_ref='wrong' WHERE "+usd,
    "UPDATE cost_records SET source_revision='2028-02-04T00:00:00.000Z' WHERE "+usd,
    "UPDATE cost_records SET source_record_key='wrong' WHERE "+usd,
    "UPDATE cost_records SET observed_at='2028-02-03T23:59:59.999Z' WHERE "+usd,
    "UPDATE cost_records SET billing_account_key='"+'c'.repeat(64)+"' WHERE "+old+" AND billing_currency='JPY'",
    "UPDATE cost_records SET observed_at='2028-02-06T08:00:01.000Z' WHERE "+old+" AND billing_currency='JPY'",
    "INSERT INTO oci_cost_empty_receipts VALUES('one','2028-02-01','2028-02-06T08:00:01.000Z')",
    tied
  ]) {
    using f=await fixture();
    let rechecked=false;
    f.race(()=>{f.sql.exec(mutation);rechecked=true;});
    await captureOciForecast(f.db,job,f.latest.filter(r=>r.billingCurrency==='USD'),()=>issuance);
    assert.equal(rechecked,true,mutation);
    assert.deepEqual(f.stored(),[],mutation);
  }
});
