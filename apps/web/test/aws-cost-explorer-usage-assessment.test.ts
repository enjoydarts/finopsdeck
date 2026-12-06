import assert from 'node:assert/strict';
import test from 'node:test';
import type { AwsCostExplorerReport } from '../../../packages/providers/aws/cost-explorer.ts';
import { assessAwsCostExplorerUsage } from '../src/lib/server/aws-cost-explorer-usage-assessment.ts';

type Day = AwsCostExplorerReport['days'][number];
const service = (service:string,amount:string,currency='USD') => ({service,amount,currency});
const day = (date:string,amounts:Day['amounts']):Day => ({date,amounts,estimated:false});
const capture = (days:Day[]):AwsCostExplorerReport =>
  ({from:'2024-02-01',to:'2024-03-03',grouping:'usage-service',requestCount:1,days});
const baselineDates = ['2024-02-02','2024-02-11','2024-02-12','2024-02-13','2024-02-14','2024-02-15','2024-02-29'];
const target = '2024-03-01';

test('only the dedicated usage capture and a real in-range date are eligible',()=>{
  const report=capture([]);
  for (const grouping of ['total','service'] as const)
    assert.equal(assessAwsCostExplorerUsage({...report,grouping},target),null);
  for (const date of ['2024-01-31','2024-03-04','2024-02-30','2024-2-29'])
    assert.equal(assessAwsCostExplorerUsage(report,date),null);
});

test('28 UTC days include leap day, exclude adjacent outside dates, and retain exact zero and independent native thresholds',()=>{
  const regular=[service('A','0'),service('Euro','10','EUR'),service('History','2','JPY')];
  const current=[service('A','1.000000000000000001'),service('B','0.000000000000000002'),service('Euro','20','EUR')];
  const report=capture([day('2024-02-01',regular),...baselineDates.map(date=>day(date,regular)),
    day(target,current),day('2024-03-02',[service('Future','300','GBP')])]);
  const result=assessAwsCostExplorerUsage(report,target,[{currency:'EUR',minimumAbsoluteIncrease:'11',minimumRelativeIncreaseBps:0}]);
  assert.ok(result);
  assert.equal(result.candidateState,'ready');
  assert.deepEqual(result.series.map(({account:a})=>[a.currency,a.kind,a.observed,a.expected,a.baseline]),[
    ['EUR','normal','20','10',{start:'2024-02-02',end:target,usableDays:7}],
    ['JPY','unavailable',null,null,{start:'2024-02-02',end:target,usableDays:7}],
    ['USD','new_spend','1.000000000000000003','0',{start:'2024-02-02',end:target,usableDays:7}]
  ]);
  assert.equal(result.series[2]!.services.comparable,1);
  assert.deepEqual(result.series[2]!.services.findings.map(f=>[f.service,f.assessment.delta]),[['A','1.000000000000000001']]);
});

test('unusable candidates have a specific state and cannot yield observations or findings',()=>{
  const good=[service('Compute','10')];
  const current=day(target,good);
  const cases:[Day[],string][]=[
    [[], 'missing'],
    [[{...current,estimated:null,amounts:[]}], 'missing'],
    [[{...current,estimated:true}], 'estimated'],
    [[{...current,estimated:null}], 'estimate_unknown'],
    [[day(target,[])], 'amounts_missing'],
    [[{...current,missingServices:['Storage']}], 'amounts_missing'],
    [[current,current], 'amounts_missing'],
    [[day(target,[...good,service('Compute','5','EUR')])], 'amounts_missing'],
    [[day(target,[...good,service('Bad','NaN')])], 'amounts_missing'],
    [[day(target,[...good,service('Bad','1','XYZ')])], 'amounts_missing'],
    [[day(target,[...good,service(' ','5')])], 'amounts_missing'],
    [[day(target,[...good,service('Correction','-0.000000000000000001')])], 'adjustment']
  ];
  for (const [rows,state] of cases) {
    const result=assessAwsCostExplorerUsage(capture([...baselineDates.map(date=>day(date,good)),...rows]),target);
    assert.equal(result?.candidateState,state);
    assert.equal(result?.series.find(s=>s.account.currency==='USD')?.account.observed,null);
    assert.ok(result?.series.every(s=>s.account.kind==='unavailable' && s.services.findings.length===0));
  }
});

test('a six-day baseline stays unavailable despite estimates, duplicates, incomplete amounts and net-positive adjustments',()=>{
  const regular=[service('Compute','2')];
  const report=capture([...baselineDates.slice(1).map(date=>day(date,regular)),
    {...day('2024-02-03',regular),estimated:true},{...day('2024-02-04',regular),estimated:null},
    day('2024-02-05',regular),day('2024-02-05',regular),{...day('2024-02-06',regular),missingServices:['Other']},
    day('2024-02-07',[...regular,service('Correction','-1')]),day(target,[service('Compute','200')])]);
  const series=assessAwsCostExplorerUsage(report,target)?.series[0];
  assert.equal(series?.account.reason,'insufficient_baseline');
  assert.equal(series?.account.baseline.usableDays,6);
  assert.deepEqual(series?.services,{present:1,comparable:0,anomalous:0,findings:[]});
});

test('service increases can stand out against a flat account, with complete explicit service baselines and exact top five ordering',()=>{
  const ids=['G','F','E','D','C','B','A'];
  const baseline=[...ids.map(id=>service(id,'0')),service('Offset','100')];
  const history=[...baselineDates,'2024-02-28'].map((date,index)=>day(date,
    index===0?baseline:[...baseline,service('Sparse','0')]));
  const current=[...ids.map(id=>service(id,id==='G'?'10.000000000000000001':'10')),service('Offset','0'),service('Sparse','30')];
  const [series]=assessAwsCostExplorerUsage(capture([...history,day(target,current)]),target)!.series;
  assert.equal(series!.account.kind,'normal');
  assert.deepEqual([series!.services.present,series!.services.comparable,series!.services.anomalous],[9,8,7]);
  assert.deepEqual(series!.services.findings.map(f=>f.service),['G','A','B','C','D']);
});
