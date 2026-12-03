import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import type { CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';
import { openRouterActivityMetric as metric, openRouterActivitySourceRef } from '../src/lib/server/openrouter-activity-evidence.ts';
import { openRouterAnomalyEligible, openRouterAnomalyProof, openRouterCostAnomalyPendingWrites } from '../src/lib/server/openrouter-cost-anomaly-tracking.ts';
import { loadOpenRouterCostIncidentAssessment } from '../src/lib/server/openrouter-cost-anomalies.ts';

const date = '2026-12-02';
const at = '2026-12-03T09:00:00.000Z';
const later = '2026-12-03T10:00:00.000Z';
const job = {connectionId:'one',generation:1,leaseToken:'lease',observedAt:at};
const start = (day:string) => day + 'T00:00:00.000Z';
const end = (day:string) => new Date(Date.parse(day)+86_400_000).toISOString();
const key = (day:string) => JSON.stringify([metric,'account','USD',start(day),end(day)]);
const point:ProviderObservation = {kind:'cost',unit:'money',resourceId:'account',metricId:metric,currency:'USD',value:'42',
  observedAt:at,periodStart:start(date),periodEnd:end(date),source:'api',quality:'actual',coverage:'account',completeness:'complete'};
const page:CollectionPage = {openRouterActivityDate:date,observations:[point],
  sources:[{id:'credits',status:'available'},{id:'activity',status:'available'}]};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const f of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f,migrations),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),
      all:()=>({results:sql.prepare(query).all(...args)}),run:()=>sql.prepare(query).run(...args)};
  }
  const db = {prepare} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,lease_token)
    VALUES ('one','openrouter','One','connected',1,'2026-01-01',0,'lease'),
      ('other','openrouter','Other','connected',1,'2026-01-01',0,'another')`);
  const select = () => sql.exec("UPDATE cost_anomaly_notification_settings SET openrouter_connection_id='one'");
  const receipt = (day:string,amount:string|null,when=at) => sql.prepare(
    "INSERT OR REPLACE INTO openrouter_activity_receipts(connection_id,charge_date,credit_amount,observed_at) VALUES ('one',?,?,?)")
    .run(day,amount,when);
  const ledger = (day:string,amount:string,when=at) => sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,
    source_record_key,mapping_version,source_type,source_ref,billing_currency,metric_id,scope,grain,completeness,
    reported_cost,charge_period_start,charge_period_end,observed_at) VALUES ('one',?,'openrouter/2','provider_api',?,
    'USD',?,'account','daily','complete',?,?,?,?)`).run(key(day),openRouterActivitySourceRef,metric,amount,start(day),end(day),when);
  const save = (day:string,amount:string,when=at) => {receipt(day,amount,when);ledger(day,amount,when);};
  const enqueue = async (input:CollectionPage=page,identity:typeof job & {historyDate?:string}=job) => {
    for (const write of openRouterCostAnomalyPendingWrites(db,identity,input)) await write.run();
  };
  const marker = ():CostAnomalyPending => ({provider:'openrouter',metricId:metric,currency:'USD',date,reportedCost:'42',
    connectionId:'one',generation:1,token:'token',observedThrough:at,billingAccountKey:null,sourceRecordKey:key(date)});
  const eligible = () => sql.prepare(`SELECT p.pending_token AS token FROM cost_anomaly_progress p JOIN connections c
    ON c.id=p.connection_id WHERE ${openRouterAnomalyEligible}`).get()?.token;
  const matches = (proof:string) => Boolean(sql.prepare(`SELECT 1 FROM cost_anomaly_progress p WHERE ${openRouterAnomalyProof}`)
    .get(...Array<null>(13).fill(null),proof));
  return {sql,db,save,ledger,receipt,select,enqueue,marker,eligible,matches,[Symbol.dispose]:()=>sql.close()};
}

test('only the selected routine lease can queue a matching closed-day USD receipt and ledger',async()=>{
  using f=fixture();
  f.save(date,'42');
  await f.enqueue();
  f.select();
  const empty=()=>assert.equal(f.sql.prepare('SELECT 1 FROM cost_anomaly_progress').get(),undefined);
  empty();
  await f.enqueue(page,{...job,generation:0});
  await f.enqueue(page,{...job,leaseToken:'expired'});
  await f.enqueue(page,{...job,historyDate:date});
  await f.enqueue({...page,error:'invalid_response'});
  await f.enqueue({...page,openRouterActivityDate:'2026-12-01'});
  await f.enqueue({...page,observations:[]});
  await f.enqueue({...page,observations:[{...point,completeness:'partial'}]});
  await f.enqueue({...page,observations:[{...point,value:'-1'}]});
  await f.enqueue({...page,sources:[{id:'activity',status:'available'}]});
  await f.enqueue({...page,sources:[{id:'credits',status:'available'},{id:'activity',status:'no_data'}]});
  empty();
  f.ledger(date,'41');
  await f.enqueue(); empty();
  f.save(date,'41');
  await f.enqueue(); empty();
  f.receipt(date,'42');
  f.ledger(date,'42');
  f.sql.exec("UPDATE cost_records SET source_type='estimate'");
  await f.enqueue(); empty();
  f.ledger(date,'42');
  await f.enqueue();
  const token=f.eligible();
  assert.ok(token);
  await f.enqueue();
  assert.equal(f.eligible(),token);
  f.save(date,'44');
  assert.equal(f.eligible(),undefined);
  f.save(date,'0',later);
  await f.enqueue({...page,observations:[{...point,value:'0',observedAt:later}]},{...job,observedAt:later});
  const zeroToken=f.eligible();
  assert.ok(zeroToken);
  assert.notEqual(zeroToken,token);
  assert.equal(f.sql.prepare('SELECT pending_reported_cost AS cost FROM cost_anomaly_progress').get()?.cost,'0');
  f.sql.exec("UPDATE cost_anomaly_progress SET pending_reported_cost='bad'");
  f.save(date,'bad',later);
  assert.equal(f.eligible(),undefined);
  f.sql.exec(`UPDATE cost_anomaly_progress SET last_assessed_day='2026-12-02',last_assessed_generation=1,
    pending_day=NULL,pending_at=NULL,pending_token=NULL,pending_generation=NULL`);
  f.save(date,'0',later);
  await f.enqueue({...page,observations:[{...point,value:'0',observedAt:later}]},{...job,observedAt:later});
  assert.equal(f.eligible(),undefined);
});

test('account proof covers missing UTC days, exact receipt rewrites, withdrawals and ledger-only changes',async()=>{
  using f=fixture();
  f.select();
  for (const day of ['25','26','27','28','29','30']) f.save('2026-11-'+day,'0');
  f.save('2026-12-01','0');
  f.save(date,'42');
  await f.enqueue();
  const result=await loadOpenRouterCostIncidentAssessment(f.db,f.marker());
  assert.equal(result?.account.kind,'new_spend');
  assert.equal(result.account.expected,'0');
  assert.equal(result.account.baseline.usableDays,7);
  assert.equal(f.matches(result.proof),true);
  for (const wrong of [{reportedCost:'99'},{billingAccountKey:'payer'},{currency:'EUR'},{observedThrough:later},
    {sourceRecordKey:'foreign'},{connectionId:'other'}]) {
    assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,{...f.marker(),...wrong}),null);
  }
  const mutate = (edit:()=>void) => {
    f.sql.exec('SAVEPOINT attempt');
    edit();
    assert.equal(f.matches(result.proof),false);
    f.sql.exec('ROLLBACK TO attempt; RELEASE attempt');
  };
  mutate(()=>f.save('2026-11-05','7'));
  mutate(()=>f.save('2026-11-25','3'));
  mutate(()=>f.receipt('2026-11-25',null));
  mutate(()=>f.ledger('2026-11-25','3'));
  mutate(()=>f.save(date,'43'));
  f.save(date,'-0');
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,{...f.marker(),reportedCost:'-0'}),null);
  f.save(date,'42');
  mutate(()=>f.sql.prepare(`UPDATE cost_records SET completeness='partial' WHERE source_record_key=?`).run(key('2026-11-25')));
  f.ledger('2026-11-25','0',later);
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,f.marker()),null);
  f.ledger('2026-11-25','0');
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,metric_id,scope,grain,completeness,observed_at) VALUES ('one',json_array('openrouter/activity_absence',
    '2026-11-25'),'openrouter/activity_absence','provider_api',?,'USD',?,'account','daily','unknown',?)`)
    .run(openRouterActivitySourceRef,metric,later);
  assert.equal(f.matches(result.proof),false);
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,f.marker()),null);
  f.sql.exec("DELETE FROM cost_records WHERE mapping_version='openrouter/activity_absence'");
  f.receipt('2026-11-05',null,later);
  assert.equal(await loadOpenRouterCostIncidentAssessment(f.db,f.marker()),null);
});
