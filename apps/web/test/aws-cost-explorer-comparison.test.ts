import assert from 'node:assert/strict';
import test from 'node:test';
import { nextUtcDay } from '../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import type { AwsCostExplorerReport } from '../../../packages/providers/aws/cost-explorer.ts';
import { compareAwsCostExplorerReport } from '../src/lib/server/aws-cost-explorer-comparison.ts';

const total=(amount:string,currency='USD')=>({service:null,amount,currency});
const service=(service:string,amount:string,currency='USD')=>({service,amount,currency});
const report=(from:string,to:string,days:AwsCostExplorerReport['days'],grouping:AwsCostExplorerReport['grouping']='total')=>
  ({from,to,days,grouping,requestCount:1});
const days=(from:string,to:string)=>{
  const dates:string[]=[];
  for (let date=from;date<=to;date=nextUtcDay(date)) dates.push(date);
  return dates;
};

test('AWS saved daily totals retain exact native precision, a signed amount and explicit zero',()=>{
  const from='2026-12-01',to='2026-12-02';
  const saved=report(from,to,[
    {date:from,estimated:false,amounts:[total('-0.000000000000000001')]},
    {date:to,estimated:false,amounts:[total('0')]}
  ]);
  const result=compareAwsCostExplorerReport(saved,'day');
  assert.ok(result);
  assert.deepEqual(result.windows,{current:{start:to,end:'2026-12-03'},previous:{start:from,end:to}});
  assert.deepEqual(result.comparisons.map(row=>[row.currency,row.current,row.previous,row.delta]),
    [['USD','0','-0.000000000000000001','0.000000000000000001']]);
  assert.deepEqual(result.gaps,[]);
});

test('AWS compares two closed leap-year months and equal elapsed month days using the report cutoff',()=>{
  const from='2024-02-01',to='2024-03-31';
  const readings=days(from,to).map(date=>({date,estimated:false,amounts:[total(date<'2024-03-01'?'1':'2')]}));
  const saved=report(from,to,readings);
  const full=compareAwsCostExplorerReport(saved,'month');
  assert.ok(full);
  assert.deepEqual(full.windows,{current:{start:'2024-03-01',end:'2024-04-01'},previous:{start:'2024-02-01',end:'2024-03-01'}});
  assert.deepEqual(full.comparisons.map(row=>[row.current,row.previous,row.delta]),[['62','29','33']]);
  assert.equal(compareAwsCostExplorerReport(saved,'monthToDate'),null);
  const partial=compareAwsCostExplorerReport(report(from,'2024-03-30',readings.slice(0,-1)),'monthToDate');
  assert.ok(partial);
  assert.deepEqual(partial.windows,{current:{start:'2024-03-01',end:'2024-03-30'},previous:{start:'2024-02-01',end:'2024-03-01'}});
  assert.deepEqual(partial.comparisons.map(row=>[row.current,row.previous,row.delta]),[['58','29','29']]);
});

test('AWS skips each unavailable day and diagnoses original currencies independently',()=>{
  const from='2026-11-19',to='2026-12-02';
  const readings=days(from,to).flatMap<AwsCostExplorerReport['days'][number]>((date,index)=>{
    if (index===0) return [];
    if (index===1) return [{date,estimated:null,amounts:[]}];
    if (index===2) return [{date,estimated:true,amounts:[total('500')]}];
    if (index===3) return [{date,estimated:null,amounts:[total('2','EUR')]}];
    if (index===4) return [{date,estimated:false,amounts:[]}];
    return [{date,estimated:false,amounts:[total('1')]}];
  });
  const result=compareAwsCostExplorerReport(report(from,to,readings),'week');
  assert.ok(result);
  assert.deepEqual(result.coverage.previous,{expected:7,observed:2,estimated:1,estimateUnknown:1,missing:2,amountsMissing:1,unavailable:[
    {date:'2026-11-19',reason:'missing'},{date:'2026-11-20',reason:'missing'},{date:'2026-11-21',reason:'estimated'},
    {date:'2026-11-22',reason:'estimateUnknown'},{date:'2026-11-23',reason:'amountsMissing'}
  ]});
  assert.deepEqual(result.coverage.current,{expected:7,observed:7,estimated:0,estimateUnknown:0,missing:0,amountsMissing:0,unavailable:[]});
  assert.deepEqual(result.comparisons,[]);
  assert.deepEqual(result.gaps,[
    {currency:'EUR',currentObservedDays:0,previousObservedDays:0},
    {currency:'USD',currentObservedDays:7,previousObservedDays:2}
  ]);
});

test('AWS service comparisons reconcile saved groups by currency and withhold days with an unknown group amount',()=>{
  const from='2026-12-01',to='2026-12-02';
  const first={date:from,estimated:false,amounts:[service('Compute','2'),service('Support','-1'),service('Tax','12','EUR')]};
  const second={date:to,estimated:false,amounts:[service('Compute','0'),service('Storage','8')]};
  const complete=compareAwsCostExplorerReport(report(from,to,[first,second],'service'),'day');
  assert.ok(complete);
  assert.deepEqual(complete.gaps,[{currency:'EUR',currentObservedDays:0,previousObservedDays:1}]);
  assert.deepEqual(complete.comparisons.map(row=>[row.currency,row.current,row.previous,row.delta]),[['USD','8','1','7']]);
  assert.deepEqual(complete.comparisons[0]?.services,{
    items:[
      {id:'Compute',label:'Compute',current:'0',previous:'2',delta:'-2'},
      {id:'Storage',label:'Storage',current:'8',previous:'0',delta:'8'},
      {id:'Support',label:'Support',current:'0',previous:'-1',delta:'1'}
    ],residual:{current:'0',previous:'0',delta:'0'}
  });
  const missing=compareAwsCostExplorerReport(report(from,to,[first,{...second,missingServices:['Unreported']}],'service'),'day');
  assert.ok(missing);
  assert.equal(missing.coverage.current.amountsMissing,1);
  assert.deepEqual(missing.comparisons,[]);
});

const typed=(name:string,usageType:string,amount:string,currency='USD')=>({...service(name,amount,currency),usageType});

test('Usage comparisons sum native costs by service and attribute only explicitly comparable tuples',()=>{
  const from='2026-12-01',to='2026-12-02';
  const previous=[typed('Compute','Hours','1'),typed('Compute','','2'),typed('Storage','Hours','0'),
    typed('Storage','Sparse','7'),typed('Other','Hours','8','EUR')];
  const current=[typed('Compute','Hours','1.000000000000000001'),typed('Compute','','-1'),typed('Storage','Hours','4'),
    typed('Other','Hours','9','EUR')];
  const saved=report(from,to,[{date:from,estimated:false,amounts:previous},{date:to,estimated:false,amounts:current}],'usage-service-type');
  const result=compareAwsCostExplorerReport(saved,'day');
  assert.ok(result);
  assert.deepEqual(result.comparisons.map(r=>[r.currency,r.delta]),[['EUR','1'],['USD','-5.999999999999999999']]);
  const usd=result.comparisons[1]!;
  assert.deepEqual(usd.services.items.map(row=>[row.id,row.previous,row.current]),[['Compute','3','0.000000000000000001'],['Storage','7','4']]);
  assert.deepEqual(usd.usageTypes?.items.map(row=>[row.id,row.previous,row.current,row.delta]),[
    [JSON.stringify(['Compute','Hours']),'1','1.000000000000000001','0.000000000000000001'],
    [JSON.stringify(['Storage','Hours']),'0','4','4']
  ]);
  assert.deepEqual(usd.usageTypes?.residual,{previous:'9',current:'-1',delta:'-10'});
});

test('Usage type comparisons withhold missing, malformed and duplicate tuple observations',()=>{
  const from='2026-12-01',to='2026-12-02',row=typed('Compute','Hours','2');
  const previous={date:from,estimated:false,amounts:[row]};
  for (const current of [
    {amounts:[row],missingUsageTypes:[{service:'Compute',usageType:''}]},
    {amounts:[row,{...row,currency:'JPY'}]}, {amounts:[service('Compute','0')]},
    {amounts:[{...row,usageType:'bad\u0000name'}]}, {amounts:[{...row,amount:'NaN'}]}
  ]) {
    const result=compareAwsCostExplorerReport(report(from,to,[previous,{...current,date:to,estimated:false}],'usage-service-type'),'day');
    assert.equal(result?.coverage.current.amountsMissing,1);
    assert.deepEqual(result?.comparisons,[]);
  }
});

test('saved Usage reports with malformed dates or missing days cannot create comparisons',()=>{
  const saved=report('2026-12-01','2026-12-02',[],'usage-service-type');
  assert.equal(compareAwsCostExplorerReport({...saved,days:null} as unknown as AwsCostExplorerReport,'day'),null);
  const malformed=compareAwsCostExplorerReport({...saved,days:[null]} as unknown as AwsCostExplorerReport,'day');
  assert.deepEqual(malformed?.comparisons,[]);
});

test('Usage type month-to-date and weekly windows only attribute types observed on every included UTC date',()=>{
  const from='2024-02-01',to='2024-03-14';
  const readings=days(from,to).map(date=>({
    date,estimated:false,amounts:[
      typed('A',' ','1'),...(date==='2024-03-10'?[]:[typed('A','Hours','3')]),
      typed('B','Hours',date<'2024-03-01'?'0':'2')
    ]
  }));
  const saved=report(from,to,readings,'usage-service-type');
  for (const [period,prior,current] of [['week','21','18'],['monthToDate','42','39']] as const) {
    const result=compareAwsCostExplorerReport(saved,period)?.comparisons[0];
    assert.ok(result);
    assert.deepEqual(result.usageTypes?.items.map(item=>JSON.parse(item.id)),[['A',' '],['B','Hours']]);
    assert.deepEqual(result.usageTypes?.residual,{previous:prior,current,delta:'-3'});
  }
});
