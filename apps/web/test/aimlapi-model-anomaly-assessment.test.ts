import assert from 'node:assert/strict';
import test from 'node:test';
import { assessAimlapiModelAnomalies } from '../src/lib/server/aimlapi-model-anomaly-assessment.ts';

const target='2026-12-03';
const thresholds={minimumAbsoluteIncrease:'2',minimumRelativeIncreaseBps:5000};
const dateBefore=(days:number)=>new Date(Date.parse(target)-days*86_400_000).toISOString().slice(0,10);
const model=(name:string,amount:string)=>({id:'model/'+name,label:name,amount});
const day=(days:number,amount:string,resources?:readonly ReturnType<typeof model>[])=>({date:dateBefore(days),amount,resources});
const baseline=(amount:string,resources:readonly ReturnType<typeof model>[])=>Array.from({length:7},(_,i)=>day(7-i,amount,resources));

test('detects a named model spike when another model offsets it and account spend is stable',()=>{
  const days=[...baseline('10',[model('a','1'),model('b','9')]),day(0,'10',[model('a','8.000000000000000001'),model('b','1.999999999999999999')])];
  const report=assessAimlapiModelAnomalies(target,thresholds,days);
  assert.equal(report.state,'ready');
  assert.deepEqual({present:report.present,comparable:report.comparable,anomalous:report.anomalous},{present:2,comparable:2,anomalous:1});
  const first=report.findings[0];
  assert.ok(first);
  const {id,label,assessment}=first;
  assert.deepEqual([id,label,assessment.kind,assessment.expected,assessment.observed,assessment.delta,assessment.baseline.usableDays],
    ['model/a','a','spike','1','8.000000000000000001','7.000000000000000001',7]);
});

test('recognizes zero only when explicit or a fully attributed day proves model absence',()=>{
  const exact=baseline('1',[model('b','1')]);
  const active=day(0,'3',[model('a','3')]);
  const ready=assessAimlapiModelAnomalies(target,thresholds,[...exact,active]);
  assert.equal(ready.state,'ready');
  assert.equal(ready.findings[0]?.assessment.kind,'new_spend');

  const mixed=assessAimlapiModelAnomalies(target,thresholds,[...exact.slice(1),day(7,'1',[model('a','0')]),active]);
  assert.equal(mixed.state,'ready');
  assert.equal(mixed.findings[0]?.assessment.kind,'new_spend');

  for (const unproved of [day(7,'1',[]),day(7,'0')]) {
    const detail=assessAimlapiModelAnomalies(target,thresholds,[...exact.slice(1),unproved,active]);
    assert.deepEqual(detail,{state:'ready',present:1,comparable:0,anomalous:0,findings:[]});
  }
  const absent=assessAimlapiModelAnomalies(target,thresholds,[...exact,day(0,'3')]);
  assert.deepEqual(absent,{state:'unavailable'});
});

test('ranks exact model deltas, keeps the number of findings and bounds what is returned',()=>{
  const candidate=Array.from({length:32},(_,i)=>model('g'+String(i).padStart(2,'0'),String(i+2)));
  const days=baseline('0',[]);
  const exact=assessAimlapiModelAnomalies(target,thresholds,[...days,day(0,'560',candidate)]);
  assert.equal(exact.state,'ready');
  assert.deepEqual([exact.present,exact.comparable,exact.anomalous],[32,32,32]);
  assert.deepEqual(exact.findings.map(r=>r.id),['model/g31','model/g30','model/g29','model/g28','model/g27']);
  assert.deepEqual(assessAimlapiModelAnomalies(target,thresholds,[...days,day(0,'600',[...candidate,model('more','1')])]),
    {state:'too_many'});
});
