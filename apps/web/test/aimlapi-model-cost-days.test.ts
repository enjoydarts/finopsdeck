import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/types.ts';
import { accountKey, aimlapiWalletCharge, mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { aimlapiModelCostDayWrites } from '../src/lib/server/aimlapi-model-cost-days.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';

const date='2026-11-19',received='2026-11-20T10:00:00.000Z',later='2026-11-20T10:01:00.000Z';
const id='485372961';
const job={connectionId:'c',generation:1,leaseToken:'owner',observedAt:later};
const source='aimlapi-model-charges';
function page(amount:string|null,at=received,day=date):CollectionPage {
  const periodStart=day+'T00:00:00.000Z',periodEnd=new Date(Date.parse(periodStart)+86400000).toISOString();
  const observations:ProviderObservation[]=amount===null?[]:[{metricId:aimlapiWalletCharge,resourceId:'account',kind:'cost',unit:'money',
    currency:'USD',coverage:'account',completeness:'complete',quality:'actual',source:'api',periodStart,periodEnd,reportedDate:day,
    observedAt:at,value:amount,costEvidence:{billingAccountId:id}}];
  return {observations,sources:[amount===null?{id:source,status:'unavailable',error:'invalid_response'}:{id:source,status:'available'}],
    aimlapiModelCostDay:{billingAccountId:id,postingDate:day,observedAt:at,status:amount===null?'invalid':'complete'}};
}
function fixture() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(n=>n.endsWith('.sql')).sort())sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES ('c','aimlapi','Fixture','connected','2026-03-01',0,1,'owner')`);
  const db={prepare(query:string){return {bind(...args:SQLInputValue[]){return {run:()=>sql.prepare(query).run(...args)};}};}} as unknown as D1Database;
  const write=async (p:CollectionPage,j:typeof job & {historyDate?:string}=job)=>{
    const records=await mapCostRecords('aimlapi','c',p.observations);
    for(const stmt of [...costRecordWrites(db,j,records),...await aimlapiModelCostDayWrites(db,j,p,records)])await stmt.run();
  };
  const read=()=>sql.prepare('SELECT * FROM aimlapi_model_cost_days ORDER BY posting_date').all().map(row=>({...row}));
  return {db,sql,write,read,[Symbol.dispose]:()=>sql.close()};
}

test('day proof requires exact scoped points, normalized cost, durable ledger and current lease',async()=>{
  using f=fixture();
  const p=page('0');
  const records=await mapCostRecords('aimlapi','c',p.observations);
  const run=async (input:CollectionPage, mapped=records)=>{
    for(const stmt of await aimlapiModelCostDayWrites(f.db,job,input,mapped))await stmt.run();
  };
  await run(p);assert.deepEqual(f.read(),[]);
  for(const stmt of costRecordWrites(f.db,job,records))await stmt.run();
  await run({...p,aimlapiModelCostDay:{...p.aimlapiModelCostDay!,billingAccountId:'222'}});
  await run({...p,observations:[]});
  await run(p,[{...records[0]!,grain:'month_to_date'}]);
  await f.write(p,{...job,leaseToken:'lost'});
  await f.write(p,{...job,generation:2});
  await f.write(p,{...job,historyDate:date});
  assert.deepEqual(f.read(),[]);
  await run(p);
  assert.deepEqual(f.read(),[{connection_id:'c',generation:1,billing_account_key:await accountKey('aimlapi',id),posting_date:date,observed_at:received,amount:'0',model_charges:'[]'}]);
});

function withModels(p:CollectionPage,charges:readonly [string,string][]):CollectionPage {
  const base=p.observations[0]!;
  const observations:ProviderObservation[]=charges.map(([resourceId,value])=>({
    metricId:'aimlapi.daily_model_charge_amount',resourceId,value,kind:'gauge',unit:'money',currency:'USD',coverage:'resource',
    completeness:'complete',quality:'actual',source:'api',periodStart:base.periodStart,periodEnd:base.periodEnd,
    reportedDate:base.reportedDate,observedAt:base.observedAt
  }));
  return {...p,observations:[...p.observations,...observations]};
}

test('binds exact same-receipt model amounts to a verified total and rejects a tied contradiction',async()=>{
  using f=fixture();
  const a='model/vendor%2FA',b='model/vendor%2FB',total='12.000000000000000003';
  const first=withModels(page(total),[[b,'7'],[a,'4.000000000000000002']]);
  const read=()=>[f.read()[0]?.amount,f.read()[0]?.model_charges];
  const expected=JSON.stringify([[a,'4.000000000000000002'],[b,'7']]);
  await f.write(first);
  assert.deepEqual(read(),[total,expected]);
  await f.write(withModels(page(total),[[a,'4.000000000000000002'],[b,'7']]));
  assert.deepEqual(read(),[total,expected]);
  await f.write(withModels(page(total),[[a,'7'],[b,'4.000000000000000002']]));
  assert.deepEqual(read(),[total,null]);
  await f.write(first);
  assert.deepEqual(read(),[total,null]);
  await f.write(withModels(page(total,later),[[b,'7'],[a,'4.000000000000000002']]));
  assert.deepEqual(read(),[total,expected]);
  await f.write(page(null,later));
  assert.deepEqual(read(),[null,null]);
});

test('withholds malformed model splits without withholding the verified account amount',async()=>{
  const p=page('12');
  const a='model/vendor%2FA';
  const wrongObservation=withModels(p,[[a,'4']]);
  const cases:CollectionPage[]=[
    withModels(p,[[a,'12.000000000000000001']]),withModels(p,[[a,'4'],[a,'6']]),withModels(p,[['account','4']]),
    withModels(p,[['model/vendor%2fA','4']]),withModels(p,[[a,'-1']]),withModels(p,[[a,'1.00']]),
    withModels(p,Array.from({length:129},(_,i)=>['model/a'+String(i),'0'])),
    {...wrongObservation,observations:[p.observations[0]!,{...wrongObservation.observations[1]!,observedAt:later}]}
  ];
  for(const input of cases){
    using f=fixture();
    await f.write(input);
    assert.deepEqual([f.read()[0]?.amount,f.read()[0]?.model_charges],['12',null]);
  }
});

test('a newer invalid or tied contradictory receipt masks the day until a later complete read',async()=>{
  using f=fixture();
  await f.write(page('1.000000000000000001'));
  await f.write(page('2'));
  assert.equal(f.read()[0]?.amount,null);
  await f.write(page('1.000000000000000001'));
  assert.equal(f.read()[0]?.amount,null);
  await f.write(page('0',later));
  await f.write(page(null,received));
  assert.equal(f.read()[0]?.amount,'0');
  const invalid=page(null,later);
  await f.write({...invalid,aimlapiModelCostDay:{...invalid.aimlapiModelCostDay!,billingAccountId:Number(id) as unknown as string}});
  await f.write({...invalid,aimlapiModelCostDay:{...invalid.aimlapiModelCostDay!,observedAt:null as unknown as string}});
  for(const error of ['rate_limited','timeout','unauthorized','upstream_error'] as const){
    await f.write({...invalid,error,sources:[{id:source,status:'unavailable',error}]});
  }
  assert.equal(f.read()[0]?.amount,'0');
  await f.write({...invalid,error:'rate_limited',sources:[...invalid.sources!,{id:'aimlapi-key-usage',status:'unavailable',error:'rate_limited'}]});
  assert.deepEqual([f.read()[0]?.amount,f.read()[0]?.observed_at],[null,later]);
});

test('history must be pending for its authenticated date and December retains both preceding months',async()=>{
  using f=fixture();
  const october='2026-10-01',september='2026-09-30';
  f.sql.prepare("INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('c',?,?,'pending')").run(october,october);
  await f.write(page('17',received,october));
  await f.write(page('17',received,october),{...job,historyDate:date});
  assert.deepEqual(f.read(),[]);
  await f.write(page('17',received,october),{...job,historyDate:october});
  assert.deepEqual(f.read().map(row=>row.amount),['17']);
  const december='2026-12-01T00:00:00.000Z';
  f.sql.prepare('UPDATE connection_backfills SET next_date=?,end_date=?').run(september,september);
  await f.write(page('5',december,september),{...job,observedAt:december,historyDate:september});
  assert.deepEqual(f.read().map(row=>row.posting_date),[october]);
  f.sql.prepare('INSERT INTO aimlapi_month_end_forecasts VALUES (?,?,?,?,?,?,?,?)').run('c',1,await accountKey('aimlapi',id),'2026-10-25','2026-10-25T10:00:00.000Z',24,'1','31');
  await f.write(page('2',december,'2026-11-30'),{...job,observedAt:december});
  assert.deepEqual(f.read().map(row=>row.posting_date),[october,'2026-11-30']);
  assert.equal(f.sql.prepare('SELECT * FROM aimlapi_month_end_forecasts').get(),undefined);
});

for (const [year,lastFebruaryDay,oldest] of [
  ['2025','2025-02-28','2025-01-01'],
  ['2024','2024-02-29','2024-01-01']
] as const) {
  test(`March 1 retains model-cost proof from ${oldest} and issued forecasts from February 1`,async()=>{
    using f=fixture();
    const beforeMidnight=lastFebruaryDay+'T23:59:59.999Z',completion=year+'-03-01T00:00:00.001Z';
    const prior=new Date(Date.parse(oldest+'T00:00:00Z')-86_400_000).toISOString().slice(0,10);
    const importDay=async (date:string,amount:string,at:string,completedAt:string)=>{
      f.sql.prepare("INSERT OR REPLACE INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('c',?,?,'pending')").run(date,date);
      await f.write(page(amount,at,date),{...job,historyDate:date,observedAt:completedAt});
    };
    await importDay(prior,'7',beforeMidnight,beforeMidnight);
    await importDay(oldest,'1',beforeMidnight,beforeMidnight);
    const payer=await accountKey('aimlapi',id);
    for (const date of [year+'-01-31',year+'-02-24']) {
      f.sql.prepare('INSERT INTO aimlapi_month_end_forecasts VALUES (?,?,?,?,?,?,?,?)')
        .run('c',1,payer,date,date+'T09:00:00.000Z',Number(date.slice(-2))-1,'1','31');
    }
    await f.write(page('2',completion,lastFebruaryDay),{...job,observedAt:completion});
    assert.deepEqual(f.read().map(r=>r.posting_date),[oldest,lastFebruaryDay]);
    assert.deepEqual(f.sql.prepare('SELECT forecast_date FROM aimlapi_month_end_forecasts').all().map(r=>r.forecast_date),[year+'-02-24']);
    // A backfill can receive its ledger before midnight and commit after the UTC month changes.
    await importDay(prior,'7',beforeMidnight,completion);
    await importDay(oldest,'3',completion,completion);
    assert.deepEqual(f.read().map(r=>[r.posting_date,r.amount]),[[oldest,'3'],[lastFebruaryDay,'2']]);
    assert.equal(f.sql.prepare('SELECT reported_cost FROM cost_records WHERE reported_date=?').get(prior)?.reported_cost,'7');
  });
}
