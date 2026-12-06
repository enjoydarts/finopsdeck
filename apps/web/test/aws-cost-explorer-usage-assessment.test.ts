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

test('sparse service history keeps legacy coverage while typed service and tuple findings use seven observations',()=>{
  const ids=['G','F','E','D','C','B','A'];
  const baseline=[...ids.map(id=>service(id,'0')),service('Offset','100')];
  const history=[...baselineDates,'2024-02-28'].map((date,index)=>day(date,
    index===0?baseline:[...baseline,service('Sparse','0')]));
  const current=[...ids.map(id=>service(id,id==='G'?'10.000000000000000001':'10')),service('Offset','0'),service('Sparse','30')];
  const report=capture([...history,day(target,current)]);
  const [series]=assessAwsCostExplorerUsage(report,target)!.series;
  assert.equal(series!.account.kind,'normal');
  assert.deepEqual([series!.services.present,series!.services.comparable,series!.services.anomalous],[9,8,7]);
  assert.deepEqual(series!.services.findings.map(f=>f.service),['G','A','B','C','D']);

  const typedDays=report.days.map(day=>({...day,amounts:day.amounts.map(row=>({...row,usageType:'Hours'}))}));
  const [typedSeries]=assessAwsCostExplorerUsage({...report,grouping:'usage-service-type',days:typedDays},target)!.series;
  for (const summary of [typedSeries!.services,typedSeries!.usageTypes!]) {
    assert.deepEqual([summary.present,summary.comparable,summary.anomalous],[9,9,8]);
    assert.deepEqual(summary.findings.map(f=>f.service),['Sparse','G','A','B','C']);
  }
});

const typed=(name:string,usageType:string,amount:string,currency='USD')=>({...service(name,amount,currency),usageType});

test('tuple findings use seven explicit days, exact native thresholds and expose increases hidden in flat services',()=>{
  const baseline=[typed('Compute','Hours','0'),typed('Compute','','10'),typed('Storage','Hours','1'),
    typed('Tax','Hours','1','EUR')];
  const history=baselineDates.map(date=>day(date,baseline));
  history.push(day('2024-02-28',[typed('Compute','','10'),typed('Storage','Hours','1')]));
  const current=[typed('Compute','Hours','1.000000000000000001'),typed('Compute','','8.999999999999999999'),
    typed('Storage','Hours','1'),typed('Storage','Sparse','9'),typed('Tax','Hours','2','EUR')];
  const report={...capture([...history,day(target,current)]),grouping:'usage-service-type' as const};
  const result=assessAwsCostExplorerUsage(report,target,[{currency:'EUR',minimumAbsoluteIncrease:'1.01',minimumRelativeIncreaseBps:0}]);
  assert.ok(result);
  const [eur,usd]=result.series;
  assert.equal(eur?.usageTypes?.anomalous,0);
  assert.ok(usd && usd.usageTypes);
  assert.deepEqual(usd.services.findings.map(f=>f.service),['Storage']);
  assert.deepEqual([usd.usageTypes.present,usd.usageTypes.comparable,usd.usageTypes.anomalous,usd.usageTypes.unattributed],[3,2,1,1]);
  assert.deepEqual(usd.usageTypes.findings.map(f=>[f.service,f.usageType,f.assessment.baseline.usableDays,f.assessment.delta]),
    [['Compute','Hours',7,'1.000000000000000001']]);
});

test('malformed, missing, estimated and negative tuple days are not evidence',()=>{
  const good=typed('Compute','Hours','0');
  const history=baselineDates.map(date=>day(date,[good]));
  const current=day(target,[good]);
  const cases:[Day,string][]=[
    [{...current,missingUsageTypes:[{service:'Compute',usageType:''}]},'amounts_missing'],
    [day(target,[good,{...good,currency:'JPY'}]),'amounts_missing'],
    [day(target,[service('Compute','0')]),'amounts_missing'],
    [day(target,[{...good,usageType:'bad\u0000name'}]),'amounts_missing'],
    [day(target,[good,{...good,usageType:'Discount',amount:'-0.00001'}]),'adjustment'],
    [{...current,estimated:true},'estimated'],
    [{...current,estimated:null,amounts:[],missingUsageTypes:[{service:'Compute',usageType:''}]},'estimate_unknown']
  ];
  for (const [candidate,state] of cases) {
    const report={...capture([...history,candidate]),grouping:'usage-service-type' as const};
    const result=assessAwsCostExplorerUsage(report,target);
    assert.equal(result?.candidateState,state);
    assert.equal(result?.series[0]?.account.observed,null);
    assert.deepEqual(result?.series[0]?.usageTypes,{present:0,comparable:0,anomalous:0,unattributed:0,findings:[]});
  }
});

test('Usage findings are bounded after ranking all eligible tuples by exact absolute impact',()=>{
  const names=['G','F','E','D','C','B','A'];
  const rows=(candidate:boolean)=>names.map(name=>typed('Service',name,candidate?(name==='F'?'2.000000000000000001':'2'):'0'));
  const report={...capture([...baselineDates.map(date=>day(date,rows(false))),day(target,rows(true))]),grouping:'usage-service-type' as const};
  const result=assessAwsCostExplorerUsage(report,target)?.series[0]?.usageTypes;
  assert.equal(result?.anomalous,7);
  assert.deepEqual(result.findings.map(f=>f.usageType),['F','A','B','C','D']);
});

test('saved Usage reports without days have no assessment',()=>{
  const invalid={...capture([]),days:undefined} as unknown as AwsCostExplorerReport;
  assert.equal(assessAwsCostExplorerUsage(invalid,target),null);
});
