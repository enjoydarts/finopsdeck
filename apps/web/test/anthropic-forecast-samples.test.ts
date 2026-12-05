import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { collectAnthropicSnapshot } from '../../../packages/providers/anthropic/collection.ts';
import { findProvider } from '../../../packages/providers/src/catalog.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { anthropicForecastScopeKey, captureAnthropicForecast } from '../src/lib/server/anthropic-forecast-samples.ts';

const receipt='2028-02-04T01:00:00.000Z';
const revision='2028-02-04T00:00:00.000Z';
const committed='2028-02-04T01:00:10.000Z';
const job={connectionId:'an',generation:1,leaseToken:'lease',observedAt:committed};

async function collected() {
  const page=await collectAnthropicSnapshot(findProvider('anthropic')!,{apiKey:'fixture'},revision,async input=>{
    const isCost=new URL(String(input)).pathname==='/v1/organizations/analytics/cost';
    const data=isCost ? ['-12.5000000000000001','0','-24.9999999999999999'].map((amount,index)=>({
      starting_at:new Date(Date.UTC(2028,1,1+index)).toISOString(),
      ending_at:new Date(Date.UTC(2028,1,2+index)).toISOString(),group:{},cost:{currency:'USD',amount}
    })) : [];
    return Response.json({data,data_refreshed_at:revision,has_more:false,next_page:null});
  },()=>receipt);
  const records=await mapCostRecords('anthropic',job.connectionId,[...page.observations,...page.historicalObservations ?? []]);
  return {page,records};
}

function fixture(sql:DatabaseSync,beforeInsert?:()=>void) {
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,lease_token,last_collected_at)
    VALUES ('an','anthropic','Analytics','connected',1,'2028-01-01',0,'lease',?)`).run(committed);
  function prepare(query:string,args:SQLInputValue[]=[]){
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),run:()=>sql.prepare(query).run(...args),
      first:()=>sql.prepare(query).get(...args)??null,all:()=>({results:sql.prepare(query).all(...args)})};
  }
  return {prepare,batch(statements:ReturnType<typeof prepare>[]) {
    beforeInsert?.();
    return statements.map(statement=>statement.run());
  }} as unknown as D1Database;
}

test('a completed routine Analytics report freezes signed month-end and daily estimates from its own cost receipt',async()=>{
  using sql=new DatabaseSync(':memory:');
  const db=fixture(sql);
  const {page,records}=await collected();
  for (const statement of costRecordWrites(db,job,records)) await statement.run();
  const partialUsage={...page,error:'rate_limited' as const,sources:[
    {id:'/v1/organizations/analytics/cost',status:'available' as const},
    {id:'/v1/organizations/analytics/usage',status:'unavailable' as const,error:'rate_limited' as const}
  ]};
  await captureAnthropicForecast(db,job,partialUsage,records,()=>committed);
  const later='2028-02-04T08:00:00.000Z';
  const corrected=records.map(record=>({...record,sourceRevision:later,observedAt:later,reportedCost:'10'}));
  sql.prepare('UPDATE connections SET last_collected_at=?').run(later);
  for (const statement of costRecordWrites(db,job,corrected)) await statement.run();
  await captureAnthropicForecast(db,{...job,observedAt:later},page,corrected,()=>later);
  const scope=await anthropicForecastScopeKey('an',1);
  assert.notEqual(scope,await anthropicForecastScopeKey('an',2));
  assert.notEqual(scope,await anthropicForecastScopeKey('other',1));
  const rows=sql.prepare('SELECT * FROM utc_forecast_samples').all();
  assert.deepEqual(rows.map(row=>({...row})),[{connection_id:'an',forecast_date:'2028-02-04',currency:'USD',
    source:'anthropic_organization_analytics',billing_account_key:scope,captured_at:committed,observed_days:3,
    daily_amount:'-0.125',month_end_amount:'-3.625',model_version:1,training_observed_at:receipt,cloudflare_subscription_scope:null}]);
});

test('omissions, mixed receipts, ineligible watermarks, history and compatibility reads cannot issue a sample',async()=>{
  using sql=new DatabaseSync(':memory:');
  const db=fixture(sql);
  const {page,records}=await collected();
  for (const statement of costRecordWrites(db,job,records)) await statement.run();
  await captureAnthropicForecast(db,{...job,historyDate:'2028-02-01'},page,records,()=>committed);
  await captureAnthropicForecast(db,job,{...page,nextCursor:'token'},records,()=>committed);
  await captureAnthropicForecast(db,job,{...page,sources:[{id:'/v1/organizations/analytics/cost_report',status:'available'}]},records,()=>committed);
  await captureAnthropicForecast(db,job,{...page,sources:[{id:'/v1/organizations/analytics/cost',status:'unavailable',error:'rate_limited'}]},
    records,()=>committed);
  await captureAnthropicForecast(db,job,page,records.slice(1),()=>committed);
  await captureAnthropicForecast(db,job,page,[...records,records[0]!],()=>committed);
  for (const change of [{observedAt:committed},{sourceRevision:receipt},{sourceRevision:null},
    {sourceRevision:'2028-02-03T23:59:59.000Z'},{sourceRevision:'2028-02-04T01:00:02.000Z'},
    {billingAccountKey:'x'.repeat(64)},{sourceRecordKey:'another'},{reportedCost:'0'.repeat(500)},{reportedCost:null}]) {
    await captureAnthropicForecast(db,job,page,[{...records[0]!,...change},...records.slice(1)],()=>committed);
  }
  let ticks=0;
  await captureAnthropicForecast(db,job,page,records,()=>ticks++===0 ? committed : '2028-02-05T00:00:00.000Z');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM utc_forecast_samples').get()?.n,0);
});

test('the issue transaction rejects a superseded, tied or changed ledger winner and a replaced connection or scan',async()=>{
  const {page,records}=await collected();
  for (const race of [
    "UPDATE cost_records SET source_revision='2028-02-04T00:00:01.000Z' WHERE charge_period_start LIKE '2028-02-01%'",
    "UPDATE cost_records SET observed_at='2028-02-05T00:00:00.000Z' WHERE charge_period_start LIKE '2028-02-01%'",
    "UPDATE cost_records SET reported_cost='1' WHERE charge_period_start LIKE '2028-02-01%'",
    "UPDATE cost_records SET billing_account_key='wrong' WHERE charge_period_start LIKE '2028-02-01%'",
    `CREATE TEMP TABLE duplicate AS SELECT * FROM cost_records WHERE charge_period_start LIKE '2028-02-01%';
      UPDATE duplicate SET source_record_key='disputed'; INSERT INTO cost_records SELECT * FROM duplicate`,
    `CREATE TEMP TABLE invalid_receipt AS SELECT * FROM cost_records WHERE charge_period_start LIKE '2028-02-01%';
      UPDATE invalid_receipt SET source_record_key='invalid',observed_at='2028-02-04T02:01:00Z';
      INSERT INTO cost_records SELECT * FROM invalid_receipt`,
    "UPDATE connections SET generation=2",
    "UPDATE connections SET last_collected_at='2028-02-04T01:00:11.000Z'"
  ]) {
    using sql=new DatabaseSync(':memory:');
    const db=fixture(sql,()=>sql.exec(race));
    for (const statement of costRecordWrites(db,job,records)) await statement.run();
    await captureAnthropicForecast(db,job,page,records,()=>committed);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM utc_forecast_samples').get()?.n,0,race);
  }
});
