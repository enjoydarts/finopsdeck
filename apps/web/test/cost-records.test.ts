import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { loadProviderSpend } from '../src/lib/server/provider-spend.ts';
import { summarizeCostRows } from '../src/lib/server/cost-records.ts';

const start = '2026-11-20T00:00:00.000Z';
const end = '2026-11-21T00:00:00.000Z';
const observedAt = '2026-11-24T00:00:00.000Z';
const cloud: ProviderObservation = {
  metricId:'cloudflare.daily_d1_billed_usage_cost',kind:'cost',resourceId:'account',value:'0',unit:'money',currency:'USD',
  observedAt,periodStart:start,periodEnd:end,source:'api',quality:'actual',coverage:'account',completeness:'unknown',
  costEvidence:{billedCost:'0',effectiveCost:'19',contractedCost:'5',billingAccountId:'private-account'}
};

test('cost axes keep zero and negative adjustments while missing billed amounts stay null', async () => {
  const [zero,credit,contract,estimate] = await mapCostRecords('cloudflare','c',[
    cloud,{...cloud,value:'-1.123456789123456789',costEvidence:{billedCost:'-1.123456789123456789'}},
    {...cloud,value:'5',costEvidence:{contractedCost:'5'}}, {...cloud,value:'5',quality:'estimated'}
  ]);
  assert.equal(zero?.billedCost,'0');
  assert.equal(zero?.effectiveCost,'19');
  assert.match(zero?.billingAccountKey ?? '',/^[a-f0-9]{64}$/);
  assert.equal(credit?.billedCost,'-1.123456789123456789');
  assert.equal(contract?.billedCost,null);
  assert.equal(contract?.reportedCost,'5');
  assert.equal(estimate?.estimatedCost,'5');
  assert.equal(estimate?.billedCost,null);
  assert.equal(estimate?.effectiveCost,null);
});

test('monthly aggregation keeps currencies separate and reconciles duplicate DBs and overlapping reports', async () => {
  async function add(providerId: string, connectionId: string, point: ProviderObservation) {
    const [record] = await mapCostRecords(providerId,connectionId,[point]);
    assert.ok(record);
    return {...record,providerId};
  }
  const usage = {...cloud,coverage:'resource' as const,resourceId:'redis/same',costEvidence:undefined,metricId:'upstash.previous_day_cost'};
  const points = await Promise.all([
    add('cloudflare','cf',cloud),
    add('cloudflare','cf',{...cloud,metricId:'cloudflare.d1_billed_usage_cost',costEvidence:{billedCost:'90'}}),
    add('cloudflare','cf',{...cloud,metricId:'cloudflare.daily_other_billed_usage_cost',currency:'EUR',costEvidence:{billedCost:'-1.5'}}),
    add('upstash','up1',{...usage,value:'10.123',metricId:'upstash.monthly_cost',periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'}),
    add('upstash','up2',{...usage,value:'2.54'}),
    add('openrouter','or1',{...cloud,metricId:'openrouter.daily_inference_cost',value:'5',costEvidence:undefined})
  ]);
  const connections = [...points.map(row => ({id:row.connectionId,providerId:row.providerId})),{id:'or2',providerId:'openrouter'}];
  const summary = summarizeCostRows(points,[...new Map(connections.map(c=>[c.id,c])).values()]);
  assert.deepEqual(summary.totals,[{currency:'EUR',amount:'-1.5'},{currency:'USD',amount:'10.123'}]);
  assert.deepEqual(summary.byProvider.upstash,[{currency:'USD',amount:'10.123'}]);
  assert.equal(summary.coveredConnections,2);
});

test('legacy migration retains Cloudflare reported amount with an unknown billing axis', () => {
  const db = new DatabaseSync(':memory:');
  const migrate = (file: string) => db.exec(readFileSync(new URL(`../../../packages/db/migrations/${file}.sql`,import.meta.url),'utf8'));
  try {
    migrate('0001_initial');
    db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('c','cloudflare','CF','connected','2026-01-01',0);
      INSERT INTO observations (connection_id,resource_id,metric_id,kind,unit,value,currency,source,quality,coverage,completeness,observed_at,period_start)
      VALUES ('c','account','cloudflare.current_period_billed_usage_cost','cost','money','123.456','USD','api','actual','account','unknown',
        '2026-11-25T00:00:00.000Z','2026-11-01T00:00:00.000Z');`);
    migrate('0015_cost_records');
    assert.deepEqual({...db.prepare('SELECT billed_cost,reported_cost FROM cost_records').get()}, {billed_cost:null,reported_cost:'123.456'});
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM observations').get()?.count,1);
  } finally { db.close(); }
});

test('provider spend reconciles duplicate database credentials, daily overlap, and scoped snapshots', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = {prepare(query:string) {
    return {bind(...args:string[]) {
      return {all:async () => ({results:sql.prepare(query).all(...args)})};
    }};
  }} as unknown as D1Database;
  const connection = sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected',?,0)");
  for (const [id,provider] of [['a','upstash'],['b','upstash'],['c','example'],['d','example']]) connection.run(id,provider,id,start);
  const first = '2026-11-01T00:00:00.000Z';
  const last = '2026-12-01T00:00:00.000Z';
  const insertCost = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billed_cost,billing_period_start,billing_period_end,charge_period_start,charge_period_end,
    resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?, 'upstash/1','provider_api','provider-api','USD',?,?,?,?,?,?,?,?,'resource','complete',?)`);
  const monthly = (id:string,resource:string,amount:string,at:string) =>
    insertCost.run(id,resource,amount,first,last,null,null,resource,'upstash.monthly_cost','month_to_date',at);
  monthly('a','redis/one','8',start);
  monthly('b','redis/one','0.000000000000000019',observedAt);
  monthly('a','redis/two','2.01',observedAt);
  monthly('b','redis/future','999',last);
  insertCost.run('a','day','9',null,null,start,end,'redis/one','upstash.previous_day_cost','daily',observedAt);

  const now = new Date(observedAt);
  const total = await loadProviderSpend(db,'upstash',['a','b'],{now});
  assert.deepEqual(total.totals,[{currency:'USD',amount:'2.010000000000000019'}]);
  assert.deepEqual(total.resources.map(row => [row.resourceId,row.connectionId]),[['redis/one','b'],['redis/two','a']]);
  assert.deepEqual(total.reported,[]);
  assert.equal(total.periodStart,first);
  assert.equal(total.periodEnd,last);
  assert.equal(total.partial,false);
  assert.deepEqual((await loadProviderSpend(db,'upstash',['a'],{resourceId:'redis/two',now})).totals,[{currency:'USD',amount:'2.01'}]);
  const insertReading = sql.prepare(`INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end) VALUES ('c',?,?,?,?,'money','USD','api',?,?,'complete',?,?,?)`);
  insertReading.run('sensitive-account','example.spend','cost','7','actual','account',observedAt,start,end);
  insertReading.run('thing/one','example.spend','cost','1','actual','resource',observedAt,start,end);
  insertReading.run('thing/one','example.credits','balance','99','actual','resource',observedAt,start,end);
  insertReading.run('thing/one','example.estimated','cost','88','estimated','resource',observedAt,start,end);
  const fallback = await loadProviderSpend(db,'example',['a','b','c'],{now});
  assert.deepEqual(fallback.totals,[]);
  assert.equal(fallback.reported.length,2);
  assert.ok(!JSON.stringify(fallback).includes('sensitive-account'));
  const scoped = await loadProviderSpend(db,'example',['c'],{resourceId:'thing/one',now});
  assert.deepEqual(scoped.reported.map(row => [row.coverage,row.amount,row.periodStart,row.periodEnd]),[['resource','1',start,end]]);

  for (const [id,amount] of [['c','3.33'],['d','2.22']]) {
    insertCost.run(id,'month',amount,first,last,null,null,'shared-name','example.monthly','month_to_date',observedAt);
  }
  const separate = await loadProviderSpend(db,'example',['c','d'],{now});
  assert.deepEqual(separate.resources.map(row => [row.resourceId,row.connectionId,row.totals[0]?.amount]),[
    ['shared-name','c','3.33'],['shared-name','d','2.22']
  ]);
  assert.deepEqual(separate.totals,[{currency:'USD',amount:'5.55'}]);
});
