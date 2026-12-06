import assert from 'node:assert/strict';
import test from 'node:test';
import { neonFreeComputeModel, type NeonFreeComputeSample, type NeonFreeComputeSnapshot } from '../src/lib/server/neon-free-compute-model.ts';

const periodStart = '2026-12-01T00:00:00.000Z';
const periodEnd = '2027-01-01T00:00:00.000Z';
const observedAt = '2026-12-08T00:00:00.000Z';
const now = new Date(observedAt);
const snapshot = {periodStart,periodEnd,observedAt,usedCuSeconds:'300000',configuredLimitCuSeconds:'120000'};
const sample = (observedAt:string,usedCuSeconds:string) => ({observedAt,usedCuSeconds});
const first = sample('2026-12-05T00:00:00.000Z','210000');
const middle = sample('2026-12-07T00:00:00.000Z','250000');
const current = sample(observedAt,'300000');
const samples = [first,middle,current];

function ready(input:NeonFreeComputeSnapshot = snapshot,
  history:NeonFreeComputeSample[] = samples) {
  const result = neonFreeComputeModel(input,history,now);
  assert.equal(result.state,'ready');
  return result;
}

test('reports per-project standard allowance independently of a lower configured quota',()=>{
  const result = ready();
  assert.deepEqual([result.usedCuSeconds,result.limitCuSeconds,result.remainingCuSeconds,result.percentUsed,result.configuredLimitCuSeconds],
    ['300000','360000','60000','83.333333333333333333','120000']);
  assert.equal(result.periodStart,periodStart);
  assert.equal(result.resetAt,periodEnd);
  assert.equal(result.observedAt,observedAt);
});

test('uses elapsed time across the whole history and interval extremes for the crossing dates',()=>{
  // Rates per day: 20,000 for two days, then 50,000 for one day. Remaining: 60,000.
  assert.deepEqual(ready().forecast,{
    state:'estimated',estimatedAt:'2026-12-10T00:00:00.000Z',
    earliestAt:'2026-12-09T04:48:00.000Z',latestAt:'2026-12-11T00:00:00.000Z'
  });
  for (const previous of ['210000','210001']) {
    const uneven = [first,{...middle,usedCuSeconds:previous},current];
    const result = ready(snapshot,uneven).forecast;
    assert.equal(result.state,'estimated');
    assert.equal(result.latestAt,null);
  }
});

test('makes zero, a flat nonzero counter, an exhausted allowance and excess explicit',()=>{
  for (const usedCuSeconds of ['0','50']) {
    const result = ready({...snapshot,usedCuSeconds,configuredLimitCuSeconds:'0'},samples.map(s=>({...s,usedCuSeconds})));
    assert.equal(result.configuredLimitCuSeconds,null);
    assert.deepEqual(result.forecast,{state:'no_growth'});
    if (usedCuSeconds === '0') {
      assert.equal(result.percentUsed,'0');
      assert.equal(result.remainingCuSeconds,'360000');
    }
  }
  for (const usedCuSeconds of ['360000','9007199254740993']) {
    const result = ready({...snapshot,usedCuSeconds},[]);
    assert.deepEqual(result.forecast,{state:'exhausted'});
    assert.equal(result.remainingCuSeconds,'0');
    assert.equal(result.usedCuSeconds,usedCuSeconds);
    assert.equal(result.percentUsed,usedCuSeconds === '360000' ? '100' : '2501999792983.609166666666666667');
  }
});

test('treats a tiny growing rate and a hit exactly at reset as outside the cycle',()=>{
  assert.deepEqual(ready({...snapshot,usedCuSeconds:'1'},[...samples.slice(0,2).map(s=>({...s,usedCuSeconds:'0'})),sample(observedAt,'1')]).forecast,
    {state:'outside_cycle'});
  assert.deepEqual(ready({...snapshot,periodEnd:'2026-12-10T00:00:00.000Z'}).forecast,{state:'outside_cycle'});
});

test('preserves native reset precision and compares observations to exact fractional boundaries',()=>{
  const precise = '2026-12-10T00:00:00.000001Z';
  const result = ready({...snapshot,periodEnd:precise});
  assert.equal(result.resetAt,precise);
  assert.equal(result.forecast.state,'estimated');
  const clipped = ready({...snapshot,periodStart:'2026-12-05T00:00:00.000001Z'});
  assert.deepEqual(clipped.forecast,{state:'insufficient_evidence'});
});

test('requires the current counter, three strictly ordered monotone in-cycle samples and at least 48 hours',()=>{
  const invalid = [
    [],[first,current],[first,middle], [middle,first,current], [first,middle,middle,current],
    [first,sample('2026-12-07T00:00:00.000Z','200000'),current],
    [first,sample('2026-12-07T00:00:00.000Z','broken'),current],
    [first,middle,sample(observedAt,'299999')],[sample('2026-11-30T00:00:00.000Z','0'),middle,current],
    [sample('2026-12-06T00:00:00.001Z','210000'),middle,current]
  ];
  for (const history of invalid) assert.deepEqual(ready(snapshot,history).forecast,{state:'insufficient_evidence'});
  assert.equal(ready(snapshot,[sample('2026-12-06T00:00:00.000Z','210000'),middle,current]).forecast.state,'estimated');
});

test('rejects malformed counters, dates, out-of-cycle snapshots, future and stale data',()=>{
  for (const values of [
    {usedCuSeconds:''},{usedCuSeconds:'1.1'},{usedCuSeconds:'1e6'},{usedCuSeconds:'1'.repeat(241)},
    {configuredLimitCuSeconds:'unlimited'}, {periodEnd:'2026-12-08T00:00:00.000Z'},
    {periodStart:'2026-12-08T00:00:00.000001Z'}, {periodEnd:'2026-13-11T00:00:00.000Z'},
    {observedAt:'2026-12-07T23:59:59.000001Z'}
  ]) assert.deepEqual(neonFreeComputeModel({...snapshot,...values},samples,now),{state:'unavailable',reason:'invalid_snapshot'});
  for (const clock of ['2026-12-08T02:00:00.001Z','2026-12-07T23:59:59.999Z']) {
    assert.deepEqual(neonFreeComputeModel(snapshot,samples,new Date(clock)),{state:'unavailable',reason:'stale_snapshot'});
  }
  assert.equal(neonFreeComputeModel(snapshot,samples,new Date('2026-12-08T02:00:00.000Z')).state,'ready');
});
