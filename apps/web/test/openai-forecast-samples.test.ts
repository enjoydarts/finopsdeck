import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { collectOpenAISnapshot } from '../../../packages/providers/openai/collection.ts';
import { findProvider } from '../../../packages/providers/src/catalog.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { stampOpenAICostReceipt } from '../src/lib/server/openai-cost-coverage.ts';
import { captureOpenAIForecast, openAIForecastScopeKey } from '../src/lib/server/openai-forecast-samples.ts';

const receivedAt='2028-02-05T00:00:00.000Z';
const job={connectionId:'oa',generation:1,leaseToken:'lease',observedAt:receivedAt};
const costsPath='/v1/organization/costs';

async function collected() {
  const snapshot=await collectOpenAISnapshot(findProvider('openai')!,{apiKey:'fixture'},receivedAt,async input=>{
    const {pathname}=new URL(String(input));
    if (pathname.endsWith('/spend_alerts')) return Response.json({object:'list',has_more:false,data:[]});
    if (pathname.endsWith('/spend_limit')) return Response.json({object:'organization.spend_limit',interval:'month',
      currency:'USD',enforcement:{status:'inactive'}});
    const data=pathname===costsPath ? ['-0.125000000000000001','0','-0.249999999999999999','99999'].map((value,i)=>{
      const start_time=Date.UTC(2028,1,i+1)/1000;
      return {object:'bucket',start_time,end_time:start_time+86400,
        results:[{object:'organization.costs.result',amount:{value,currency:'usd'}}]};
    }) : [];
    return Response.json({object:'page',data,has_more:false,next_page:null});
  });
  const page=stampOpenAICostReceipt(snapshot,receivedAt);
  const records=await mapCostRecords('openai',job.connectionId,[...page.observations,...page.historicalObservations!]);
  return {page,records};
}

function fixture(sql:DatabaseSync,beforeSample?:()=>void) {
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(n=>n.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  sql.exec("INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,lease_token) VALUES('oa','openai','OpenAI','connected',1,'2028-01-01',0,'lease')");
  function prepare(query:string,args:SQLInputValue[]=[]){
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),run:()=>sql.prepare(query).run(...args),
      first:()=>sql.prepare(query).get(...args)??null,all:()=>({results:sql.prepare(query).all(...args)})};
  }
  return {prepare,batch(statements:ReturnType<typeof prepare>[]) {
    beforeSample?.();
    return statements.map(s=>s.run());
  }} as unknown as D1Database;
}

test('routine OpenAI report freezes the mature prefix for the open UTC date with signed precise costs',async()=>{
  using sql=new DatabaseSync(':memory:');
  const db=fixture(sql);
  const {page,records}=await collected();
  for(const statement of costRecordWrites(db,job,records)) await statement.run();
  await captureOpenAIForecast(db,job,page,records,()=>receivedAt);
  const scope=await openAIForecastScopeKey('oa',1);
  assert.notEqual(scope,await openAIForecastScopeKey('oa',2));
  assert.notEqual(scope,await openAIForecastScopeKey('other',1));
  const later='2028-02-05T10:00:00.000Z';
  const revisions=records.map(r=>({...r,observedAt:later,reportedCost:'25'}));
  for (const statement of costRecordWrites(db,job,revisions)) await statement.run();
  await captureOpenAIForecast(db,{...job,observedAt:later},page,revisions,()=>later);
  const rows=sql.prepare(`SELECT forecast_date,source,currency,billing_account_key,observed_days,daily_amount,month_end_amount,
    training_observed_at FROM utc_forecast_samples`).all();
  assert.deepEqual(rows.map(r=>({...r})),[{forecast_date:'2028-02-05',source:'openai_organization_cost',currency:'USD',
    billing_account_key:scope,observed_days:3,daily_amount:'-0.125',month_end_amount:'-3.625',training_observed_at:receivedAt}]);
});

test('OpenAI capture requires the entire current routine receipt even if its missing day survives in the ledger',async()=>{
  using sql=new DatabaseSync(':memory:');
  const db=fixture(sql);
  const {page,records}=await collected();
  for(const statement of costRecordWrites(db,job,records)) await statement.run();
  const afterMidnight='2028-02-06T00:00:00.000Z';
  const firstDay=records.find(r=>r.chargePeriodStart?.startsWith('2028-02-01'))!;
  await captureOpenAIForecast(db,{...job,historyDate:'2028-02-01'},page,records,()=>receivedAt);
  await captureOpenAIForecast(db,job,{...page,completedDailyCostWindow:{start:'2028-01-04',end:'2028-02-04'}},records,()=>receivedAt);
  await captureOpenAIForecast(db,job,{...page,sources:[{id:costsPath,status:'unavailable'}]},records,()=>receivedAt);
  await captureOpenAIForecast(db,job,page,records.filter(r=>r!==firstDay),()=>receivedAt);
  await captureOpenAIForecast(db,job,page,[...records,firstDay],()=>receivedAt);
  await captureOpenAIForecast(db,job,page,records.map(r=>r===firstDay ? {...r,observedAt:'2028-02-04T23:59:59.999Z'} : r),()=>receivedAt);
  let calls=0;
  await captureOpenAIForecast(db,job,page,records,()=>calls++===0 ? receivedAt : afterMidnight);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM utc_forecast_samples').get()?.n,0);
});

test('same-key overwrite or a timestamp-tied absence invalidates an OpenAI prefix during the issuing write',async()=>{
  const {page,records}=await collected();
  for (const change of [
    "UPDATE cost_records SET observed_at='2028-02-05T00:00:00.001Z' WHERE charge_period_start LIKE '2028-02-01%'",
    "INSERT INTO openai_daily_cost_absences VALUES('oa','2028-02-02','2028-02-05T00:00:00.000Z')"
  ]) {
    using sql=new DatabaseSync(':memory:');
    const db=fixture(sql,()=>sql.exec(change));
    for (const statement of costRecordWrites(db,job,records)) await statement.run();
    await captureOpenAIForecast(db,job,page,records,()=>receivedAt);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM utc_forecast_samples').get()?.n,0);
  }
});
