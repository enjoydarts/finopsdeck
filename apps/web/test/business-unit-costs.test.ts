import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { createBusinessUnitCount, loadBusinessUnitCost, removeBusinessUnitCount, updateBusinessUnitCount } from '../src/lib/server/business-unit-costs.ts';

const connectionId = '69000000-0000-4000-8000-000000000001';
const otherId = '69000000-0000-4000-8000-000000000002';
const projectId = '69000000-0000-4000-8000-000000000003';
const from = '2026-11-26';
const to = '2026-11-27';
const observedAt = '2026-12-02T00:00:00.000Z';
const now = new Date('2026-12-04T01:00:00.000Z');

function fixture(sql: DatabaseSync) {
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const prepare = (source: string, args: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => prepare(source,values),
    first: async () => sql.prepare(source).get(...args) ?? null,
    all: async () => ({results:sql.prepare(source).all(...args)}),
    run: async () => ({meta:{changes:Number(sql.prepare(source).run(...args).changes)}})
  });
  const connection = sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'paused',?,0)");
  connection.run(connectionId,'openai','OpenAI fixture',observedAt);
  connection.run(otherId,'oci','OCI fixture',observedAt);
  sql.prepare('INSERT INTO projects(id,name) VALUES (?,?)').run(projectId,'Articles');
  return {db:{prepare} as unknown as D1Database,seed:(id:string,provider:string,date:string,currency:string,amount:string,
    receipt = observedAt,key='') => {
    const end = new Date(Date.parse(date)+86_400_000).toISOString();
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,date+currency+key,provider+'/1',provider==='openai'?openaiOrganizationCostRef:ociCostAnalysisRef,
        provider==='oci' ? 'fixture-payer' : null,currency,date+'T00:00:00.000Z',end,amount,provider+'.daily_cost',receipt);
  }};
}

test('manual business units use one saved account and all daily charges in each original currency',async()=>{
  using sql = new DatabaseSync(':memory:');
  const {db,seed}=fixture(sql);
  const input = {connectionId:otherId,projectId:null,from,to,unit:'articles' as const,quantity:'3'};
  assert.equal(await createBusinessUnitCount(db,{...input,to:'2026-12-04'},now),null);
  assert.equal(await createBusinessUnitCount(db,{...input,quantity:'3.5'},now),null);
  assert.equal(await createBusinessUnitCount(db,{...input,connectionId:projectId},now),null);
  const id=await createBusinessUnitCount(db,input,now);
  assert.ok(id);
  assert.equal(await createBusinessUnitCount(db,input,now),null);
  seed(connectionId,'openai',from,'USD','100');
  seed(otherId,'oci',from,'USD','1.999999999999999999');
  seed(otherId,'oci',to,'USD','0');
  seed(otherId,'oci',to,'EUR','2');
  const report=await loadBusinessUnitCost(db,id,now);
  assert.equal(report?.count.quantity,'3');
  assert.deepEqual(report?.series.map(({currency,total,perUnit,missingCostDays})=>[currency,total,perUnit,missingCostDays]),[
    ['EUR',null,null,1],['USD','1.999999999999999999','0.666666666666666666333333333333333333',0]
  ]);
  assert.ok(report?.count.revision);
  const revision=report.count.revision;
  assert.equal(await updateBusinessUnitCount(db,id,revision,'0',now),true);
  assert.equal(await updateBusinessUnitCount(db,id,revision,'8',now),false);
  assert.equal(await removeBusinessUnitCount(db,id,revision),false);
  const zero=await loadBusinessUnitCost(db,id,now);
  assert.equal(zero?.series[1]?.perUnit,null);
  assert.equal(zero?.series[1]?.total,'1.999999999999999999');
  assert.equal(await removeBusinessUnitCount(db,id,zero!.count.revision),true);
  assert.equal(await loadBusinessUnitCost(db,id,now),null);
});

test('project unit costs follow the allocation at each UTC charge cutoff and observe supersession',async()=>{
  using sql = new DatabaseSync(':memory:');
  const {db,seed}=fixture(sql);
  const id=await createBusinessUnitCount(db,{connectionId,projectId,from,to,unit:'users',quantity:'4'},now);
  assert.ok(id);
  seed(connectionId,'openai',from,'USD','2.000000000000000004');
  seed(connectionId,'openai',to,'USD','-1.000000000000000004');
  const rule = sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES (?,?,'Articles',?,?,?)`);
  rule.run(connectionId,projectId,2500,'2026-11-01T00:00:00.000Z','2026-11-27T00:00:00.000Z');
  assert.equal((await loadBusinessUnitCost(db,id,now))?.series[0]?.missingAllocationDays,1);
  rule.run(connectionId,projectId,5000,'2026-11-27T00:00:00.000Z',null);
  const complete=await loadBusinessUnitCost(db,id,now);
  assert.deepEqual(complete?.series.map(({total,perUnit,missingCostDays,missingAllocationDays})=>
    [total,perUnit,missingCostDays,missingAllocationDays]),[['-0.000000000000000001','-0.00000000000000000025',0,0]]);

  sql.prepare('INSERT INTO openai_daily_cost_absences(connection_id,charge_day,observed_at) VALUES(?,?,?)')
    .run(connectionId,to,'2026-12-03T00:00:00.000Z');
  const missing=await loadBusinessUnitCost(db,id,now);
  assert.deepEqual(missing?.series.map(({total,perUnit,missingCostDays})=>[total,perUnit,missingCostDays]),[[null,null,1]]);
});

test('an exact zero is shown while a nonzero rate below the calculation precision is withheld',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {db,seed}=fixture(sql);
  const id=await createBusinessUnitCount(db,{connectionId,projectId:null,from,to,unit:'requests',quantity:'100000000000000000000000000000'},now);
  assert.ok(id);
  seed(connectionId,'openai',from,'USD','0');
  seed(connectionId,'openai',to,'USD','0');
  let row=(await loadBusinessUnitCost(db,id,now))?.series[0];
  assert.deepEqual([row?.total,row?.perUnit,row?.belowPrecision],['0','0',false]);
  seed(connectionId,'openai',to,'USD','0.00000001','2026-12-03T00:00:00.000Z','revision');
  row=(await loadBusinessUnitCost(db,id,now))?.series[0];
  assert.deepEqual([row?.total,row?.perUnit,row?.belowPrecision],['0.00000001',null,true]);
});
