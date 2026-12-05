import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/types.ts';
import { accountKey, aimlapiWalletCharge, mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { aimlapiWalletForecastWrites } from '../src/lib/server/aimlapi-wallet-receipts.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';

const receipt='2026-11-20T09:20:00.100Z';
const debit='2026-11-20T09:20:00.200Z';
const completion='2026-11-20T09:20:00.300Z';
const postingDate='2026-11-19';
const start=postingDate+'T00:00:00.000Z';
const end='2026-11-20T00:00:00.000Z';
const balance='-0.000000001';
const billingAccountId='123456789';
const job={connectionId:'c',generation:1,leaseToken:'lease',observedAt:completion};

const account={
  resourceId:'account',source:'api',quality:'actual',coverage:'account',completeness:'complete',
  currency:'USD'
} as const;
const points:ProviderObservation[]=[
  {...account,metricId:'aimlapi.wallet_balance',kind:'balance',unit:'money',observedAt:receipt,value:balance},
  {...account,metricId:aimlapiWalletCharge,kind:'cost',unit:'money',periodStart:start,periodEnd:end,
    reportedDate:postingDate,observedAt:debit,value:'0',costEvidence:{billingAccountId}},
  {...account,currency:undefined,metricId:'aimlapi.auto_topup_enabled',kind:'gauge',unit:'count',
    observedAt:receipt,value:'0'}
];
const page:CollectionPage={observations:points,sources:[
  {id:'aimlapi-wallet',status:'available'},
  {id:'aimlapi-billing-detail',status:'available'},
  {id:'aimlapi-model-charges',status:'available'}
],aimlapiWalletEvidence:{billingAccountId,observedAt:receipt,postingDate,debitObservedAt:debit,autoTopUpEnabled:false}};
const records=await mapCostRecords('aimlapi',job.connectionId,points);

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES ('c','aimlapi','Synthetic wallet','connected','2026-01-01',0,1,'lease');
    INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
      observed_at) VALUES ('c','account','aimlapi.wallet_balance','balance','${balance}','money','USD','api','actual','account','complete','${receipt}')`);
  const db={prepare(query:string){return {bind(...args:SQLInputValue[]){const bound=sql.prepare(query);return {
    run:()=>bound.run(...args)
  };}};}} as unknown as D1Database;
  const read=()=>sql.prepare('SELECT * FROM aimlapi_wallet_forecast_receipts').get();
  return {db,sql,read,[Symbol.dispose]:()=>sql.close()};
}

test('wallet proof binds the committed original USD balance, dated charge and known automatic funding status',async()=>{
  using f=fixture();
  assert.equal(records.length,1);
  for (const statement of costRecordWrites(f.db,job,records)) await statement.run();
  const statements=await aimlapiWalletForecastWrites(f.db,job,page,records);
  assert.equal(statements.length,1);
  await statements[0]!.run();
  assert.deepEqual({...f.read()},{
    connection_id:job.connectionId,generation:1,billing_account_key:await accountKey('aimlapi',billingAccountId),
    observed_at:receipt,collected_at:completion,posting_date:postingDate,debit_observed_at:debit,auto_top_up_enabled:0
  });
  assert.deepEqual(await aimlapiWalletForecastWrites(f.db,{...job,historyDate:postingDate},page,records),[]);
});

test('replaced ledger amounts leave the wallet known without assigning an unconfirmed latest debit',async()=>{
  using f=fixture();
  for (const statement of costRecordWrites(f.db,job,records)) await statement.run();
  f.sql.exec("UPDATE cost_records SET reported_cost='2'");
  const statements=await aimlapiWalletForecastWrites(f.db,{...job,leaseToken:'old'},page,records);
  await statements[0]!.run();
  assert.equal(f.read(),undefined);
  for (const statement of await aimlapiWalletForecastWrites(f.db,job,page,records)) await statement.run();
  assert.equal(f.read()?.debit_observed_at,null);
  assert.equal(f.read()?.observed_at,receipt);
  // An identified balance cannot be borrowed by the unscoped fallback even on an equal clock tick.
  for (const statement of await aimlapiWalletForecastWrites(f.db,job,{...page,aimlapiWalletEvidence:undefined},[])) await statement.run();
  assert.equal(f.read(),undefined);
});
