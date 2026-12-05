import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateDailyCostAnomaly } from '../../../packages/pricing/src/anomalies.ts';
import { planAimlapiModelIncidents } from '../src/lib/server/aimlapi-model-incident-state.ts';

const day='2026-12-05';
const previousDay='2026-12-04';
const previousAt='2026-12-05T00:15:00.000Z';
const context={day,connectionId:'selected',generation:3};
const assessment=(amount:string)=>evaluateDailyCostAnomaly({date:day,currency:'USD',minimumAbsoluteIncrease:'2',minimumRelativeIncreaseBps:5000,
  samples:[...Array.from({length:7},(_,i)=>({date:new Date(Date.parse(day)-(i+1)*86400000).toISOString().slice(0,10),amount:'1'})),
    {date:day,amount}]});
const model=(id:string,amount:string|null,previousAmount:string|null='0',previousObservedAt:string|null=previousAt)=>({
  modelId:'model/'+id,label:id,amount,previousAmount,previousObservedAt,assessment:amount===null ? null : assessment(amount),
  semantic:JSON.stringify(['payer',3,id,amount])
});
const episode=(id:string,patch:Partial<{lastDay:string;lastConnectionId:string;generation:number;lastReceiptAt:string;healthyDays:number}>={})=>({
  incidentId:'incident-'+id,modelId:'model/'+id,lastDay:previousDay,lastConnectionId:'selected',generation:3,lastReceiptAt:previousAt,
  recoveryThreshold:'1',healthyDays:1,...patch
});

test('a discontinued model can resolve on verified zero, and an unknown model day does not advance recovery',()=>{
  const result=planAimlapiModelIncidents(context,[model('ended','0'),model('unknown',null)],[episode('ended'),episode('unknown')]);
  assert.deepEqual(result.changes,[{incidentId:'incident-ended',modelId:'model/ended',healthyDays:2,anomalous:false}]);
  assert.deepEqual(result.openings,[]);
});

test('an over-threshold correction, missing prior proof, receipt regression, or credential change resets consecutive recovery',()=>{
  for (const [candidate,prior] of [
    [model('a','0','2'),episode('a')],
    [model('a','0',null),episode('a')],
    [model('a','0','0','2026-12-05T00:00:00.000Z'),episode('a')],
    [model('a','0'),episode('a',{generation:2})],
    [model('a','0'),episode('a',{lastConnectionId:'replaced'})],
    [model('a','0'),episode('a',{lastDay:'2026-12-03'})]
  ] as const) {
    const result=planAimlapiModelIncidents(context,[candidate],[prior]);
    assert.deepEqual(result.changes,[{incidentId:'incident-a',modelId:'model/a',healthyDays:1,anomalous:false}]);
  }
  assert.deepEqual(planAimlapiModelIncidents(context,[model('a','0')],[episode('a',{lastDay:day})]).changes,[]);
});

test('new model episodes use exact ranked increases and a successful close frees a bounded slot',()=>{
  const candidates=[model('lower','4.000000000000000001'),model('largest','4.000000000000000002'),model('active','0')];
  const active=[episode('active'),...Array.from({length:31},(_,i)=>episode('other-'+String(i)))];
  const full=planAimlapiModelIncidents(context,candidates.slice(0,2),active);
  assert.deepEqual(full.openings,[]);
  const result=planAimlapiModelIncidents(context,candidates,active);
  assert.deepEqual(result.changes,[{incidentId:'incident-active',modelId:'model/active',healthyDays:2,anomalous:false}]);
  assert.deepEqual(result.openings.map(({modelId,delta,expected})=>[modelId,delta,expected]),
    [['model/largest','3.000000000000000002','1']]);
});
