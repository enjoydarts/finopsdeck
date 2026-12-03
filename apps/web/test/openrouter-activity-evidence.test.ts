import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { budgetRuleSettings } from '../src/lib/server/alert-thresholds.ts';
import { loadCostChanges } from '../src/lib/server/cost-changes.ts';
import { costRecordWrites, loadConnectionCostRecords, loadMonthlyCosts } from '../src/lib/server/cost-records.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { openRouterActivityWrites } from '../src/lib/server/openrouter-activity-evidence.ts';

const date = '2026-12-02';
const left = '2026-12-01';
const now = new Date('2026-12-03T15:00:00.000Z');
const at = '2026-12-03T09:00:00.000Z';
const later = '2026-12-03T10:00:00.000Z';
const ending = (day:string) => new Date(Date.parse(day)+86_400_000).toISOString();
const job = {connectionId:'one',generation:1,leaseToken:'test-lease'};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const base = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(base).filter(file=>file.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,base),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),
      all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>sql.prepare(query).run(...args),
      first:async()=>sql.prepare(query).get(...args) ?? null};
  }
  const db = {prepare,batch:(statements:D1PreparedStatement[])=>Promise.all(statements.map(statement=>statement.all()))} as unknown as D1Database;
  const connect = (id = 'one') => sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES (?,'openrouter',?,'connected','2026-01-01',0,1,'test-lease')`).run(id,id);
  connect();
  async function receipt(day:string, value:string|null, receivedAt=at, options:{legacy?:boolean;model?:string;
    connectionId?:string;leaseToken?:string;history?:boolean}={}) {
    const start = day+'T00:00:00.000Z';
    const end = ending(day);
    const current = {...job,observedAt:receivedAt,connectionId:options.connectionId ?? job.connectionId,
      leaseToken:options.leaseToken ?? job.leaseToken,historyDate:options.history ? day : undefined};
    if (current.historyDate) sql.prepare(`INSERT OR REPLACE INTO connection_backfills(connection_id,next_date,end_date,status)
      VALUES (?,?,?,'pending')`).run(current.connectionId,day,day);
    const points:ProviderObservation[] = value === null ? [] : [{
      kind:'cost',metricId:'openrouter.daily_inference_cost',resourceId:'account',currency:'USD',value,unit:'money',source:'api',
      coverage:'account',completeness:'complete',quality:'actual',observedAt:receivedAt,periodStart:start,periodEnd:end,
      costEvidence:{openRouterActivityBreakdown:{providers:[{label:'Provider A',amount:value}],
        models:[{label:options.model ?? 'labs/model-v1',amount:value}]}}
    }];
    const page:CollectionPage = {observations:points,openRouterActivityDate:day,
      sources:[{id:'credits',status:'available'},{id:'activity',status:value === null ? 'no_data' : 'available'}]};
    const records = await mapCostRecords('openrouter',current.connectionId,points);
    for (const op of costRecordWrites(db,current,records)) await op.run();
    if (value !== null && current.leaseToken === job.leaseToken) {
      for (const table of current.historyDate ? ['observations'] : ['observations','metric_current']) {
        sql.prepare(`INSERT OR REPLACE INTO ${table}(connection_id,metric_id,resource_id,unit,kind,value,currency,source,
          quality,coverage,completeness,observed_at,period_start,period_end)
          VALUES (?,'openrouter.daily_inference_cost','account','money','cost',?,'USD','api','actual','account','complete',?,?,?)`)
          .run(current.connectionId,value,receivedAt,start,end);
      }
    }
    if (!options.legacy) for (const op of openRouterActivityWrites(db,current,page,records)) await op.run();
  }
  const compare = (connectionId?:string) => loadCostChanges(db,{provider:'openrouter',period:'day',now,connectionId});
  return {sql,db,connect,receipt,compare,[Symbol.dispose]:()=>sql.close()};
}

test('OpenRouter compares original daily credit amounts and both exact dimensions on one connection', async () => {
  using f = fixture();
  await f.receipt(left,'0','2026-12-02T13:00:00.000Z');
  await f.receipt(date,'1.230000000000000001');
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Project',5000,'2026-12-02')`);
  const result = await f.compare();
  const [row] = result.comparisons;
  assert.equal(result.state,'ready');
  assert.equal(row?.delta,'1.230000000000000001');
  assert.equal(row?.openRouterProviderCoverage,'complete');
  assert.equal(row?.openRouterModelCoverage,'complete');
  assert.deepEqual(row?.services.items,[{id:'provider/Provider%20A',label:'Provider A',previous:'0',current:'1.230000000000000001',delta:'1.230000000000000001'}]);
  assert.equal(row?.resources.items[0]?.id,'model/labs%2Fmodel-v1');
  assert.equal(row?.projects.items[0]?.current,'0.6150000000000000005');
  f.connect('two');
  assert.equal((await f.compare()).state,'ambiguous_scope');
  assert.deepEqual(await f.compare('one'),result);
});

test('empty and conflicting OpenRouter receipts suppress stale spending, preserve raw history and recover on a later zero', async () => {
  using f = fixture();
  await f.receipt(left,'0','2026-12-02T13:00:00.000Z',{legacy:true});
  await f.receipt(date,'5',at);
  assert.equal((await f.compare()).comparisons[0]?.openRouterModelCoverage,'unavailable');
  assert.equal((await budgetRuleSettings(f.db))[0]?.available,true);
  await f.receipt(date,null,later,{leaseToken:'stale'});
  assert.equal((await f.compare()).comparisons[0]?.current,'5');
  await f.receipt(date,null,later);
  assert.equal((await f.compare()).state,'unavailable');
  assert.deepEqual(await budgetRuleSettings(f.db),[]);
  assert.deepEqual((await loadMonthlyCosts(f.db,{now})).reported.byProvider.openrouter?.totals,[{currency:'USD',amount:'0'}]);
  const connection = await loadConnectionCostRecords(f.db,'one');
  assert.ok(connection.every(row=>row.chargePeriodStart?.slice(0,10) !== date));
  const read = (includeSupersededEvidence = false) => queryMetrics(f.db,{history:true,connectionId:'one',limit:10,includeSupersededEvidence});
  assert.deepEqual((await read()).map(row=>row.value),['0']);
  assert.deepEqual((await read(true)).map(row=>row.value),['5','0']);
  await f.receipt(date,'9',later);
  assert.equal((await f.compare()).state,'unavailable');
  await f.receipt(date,'0','2026-12-03T11:00:00.000Z');
  assert.equal((await f.compare()).comparisons[0]?.current,'0');
});

test('a tied model revision leaves independently matching serving-provider and account evidence available', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z');
  await f.receipt(date,'5');
  await f.receipt(date,'5',at,{model:'labs/model-v2'});
  const row = (await f.compare()).comparisons[0];
  assert.equal(row?.delta,'3');
  assert.equal(row?.openRouterProviderCoverage,'complete');
  assert.equal(row?.services.items[0]?.delta,'3');
  assert.equal(row?.openRouterModelCoverage,'unavailable');
  assert.deepEqual(row?.resources.items,[]);
  await f.receipt(date,'5',later,{model:'labs/model-v2'});
  assert.equal((await f.compare()).comparisons[0]?.openRouterModelCoverage,'complete');
});

test('a first receipt conflicting with an equally timed legacy amount withholds the day', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z',{legacy:true});
  await f.receipt(date,'5',at,{legacy:true});
  await f.receipt(date,'8',at);
  assert.equal((await f.compare()).state,'unavailable');
  assert.deepEqual((await loadConnectionCostRecords(f.db,'one')).map(row=>row.reportedCost),['2']);
});

test('OpenRouter comparison withholds historical rows with invalid identity, key, clock, or amount', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z',{legacy:true});
  await f.receipt(date,'5',at,{legacy:true});
  const update = (column:string,value:SQLInputValue) => f.sql.prepare(`UPDATE cost_records SET ${column}=? WHERE charge_period_start=?`)
    .run(value,date+'T00:00:00.000Z');
  const key = JSON.stringify(['openrouter.daily_inference_cost','account','USD',date+'T00:00:00.000Z',ending(date)]);
  for (const [column,valid,invalid] of [['source_record_key',key,'wrong-key'],['billing_account_key',null,'invented-payer'],
    ['observed_at',at,at.replace('.000','')],['reported_cost','5','1e3']] as const) {
    update(column,invalid);
    assert.equal((await f.compare()).state,'unavailable',column);
    update(column,valid);
    assert.equal((await f.compare()).state,'ready',column);
  }
});

test('a positive historical reimport updates the tracked OpenRouter day without replacing a newer live day', async () => {
  using f = fixture();
  await f.receipt(date,'5');
  await f.receipt(date,'7',later,{history:true});
  await f.receipt(left,'138','2026-12-03T11:00:00.000Z',{history:true});
  const current = await queryMetrics(f.db,{connectionId:'one',limit:10});
  assert.deepEqual(current.map(row=>row.value),['7']);
  const measured = await queryMetrics(f.db,{connectionId:'one',history:true,limit:10});
  assert.deepEqual(measured.map(row=>row.value),['138','7']);
  const raw = await queryMetrics(f.db,{connectionId:'one',history:true,limit:10,includeSupersededEvidence:true});
  assert.deepEqual(raw.map(row=>row.value),['138','7','5']);
});

test('earlier compacted archive rows remain visible for legacy dates with no current receipt', async () => {
  using f = fixture();
  await f.receipt(date,'5',at,{legacy:true});
  f.sql.prepare(`UPDATE cost_records SET observed_at=? WHERE metric_id='openrouter.daily_inference_cost'`).run(later);
  const archive = await queryMetrics(f.db,{connectionId:'one',history:true,limit:10});
  assert.deepEqual(archive.map(row=>row.value),['5']);
});

test('an oversized project matrix preserves OpenRouter totals and independent Activity breakdowns', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z');
  await f.receipt(date,'5');
  const allocate = f.sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one',?,?,10,'2026-12-01')`);
  for (let i=0;i<129;i++) allocate.run('p'+i,'Project '+i);
  const report = await f.compare();
  assert.equal(report.state,'ready');
  assert.equal(report.comparisons[0]?.delta,'3');
  assert.equal(report.comparisons[0]?.openRouterProviderCoverage,'complete');
  assert.equal(report.comparisons[0]?.openRouterProjectCoverage,'too_many');
  assert.deepEqual(report.comparisons[0]?.projects.items,[]);
});
