import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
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
