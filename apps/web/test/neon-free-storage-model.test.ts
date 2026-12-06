import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { neonFreeStorageForecast, neonFreeStorageUtilization } from '../src/lib/server/neon-free-storage-model.ts';

const base = '2026-12-06T10:00:00.000Z';
const middle = '2026-12-07T10:00:00.000Z';
const current = '2026-12-08T10:00:00.000Z';
function samples(first:string,second:string,third:string) {
  return [{observedAt:base,usedBytes:first},{observedAt:middle,usedBytes:second},{observedAt:current,usedBytes:third}];
}

test('Neon Free keeps project and organization decimal caps independent, including zero and overage',()=>{
  deepEqual(neonFreeStorageUtilization('800000000','project'),{
    usedBytes:'800000000',limitBytes:'1000000000',remainingBytes:'200000000',percentUsed:'80'
  });
  deepEqual(neonFreeStorageUtilization('0','organization'),{
    usedBytes:'0',limitBytes:'20000000000',remainingBytes:'20000000000',percentUsed:'0'
  });
  equal(neonFreeStorageUtilization('21000000000','organization').percentUsed,'105');
  equal(neonFreeStorageUtilization('1000000001','project').remainingBytes,'0');
});

test('Neon preserves decreases in logical size and expresses a rolling positive growth estimate',()=>{
  const history = samples('100000000','180000000','160000000');
  deepEqual(neonFreeStorageForecast(history[2]!,history,new Date(current)),{
    state:'estimated',estimatedAt:'2027-01-05T10:00:00.000Z',
    earliestAt:'2026-12-18T22:00:00.000Z',latestAt:null
  });
});

test('Neon represents reached limits, insufficient readings, declining storage and the horizon separately',()=>{
  for (const [history,state] of [
    [samples('200000000','100000000','120000000'),'no_growth'],
    [samples('0','0','1'),'beyond_horizon'],
    [samples('0','1000000','1000000000'),'exhausted']
  ] as const) equal(neonFreeStorageForecast(history[2]!,history,new Date(current)).state,state);
  const history = samples('0','100000000','200000000');
  equal(neonFreeStorageForecast(history[2]!,history.slice(1),new Date(current)).state,'insufficient_evidence');
  equal(neonFreeStorageForecast(history[2]!,[history[0]!,history[0]!,history[2]!],new Date(current)).state,'insufficient_evidence');
  equal(neonFreeStorageForecast(history[2]!,history,new Date('2026-12-08T15:00:00Z')).state,'insufficient_evidence');
});
