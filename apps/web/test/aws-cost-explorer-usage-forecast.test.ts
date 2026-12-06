import assert from 'node:assert/strict';
import test from 'node:test';
import type { AwsCostExplorerReport } from '../../../packages/providers/aws/cost-explorer.ts';
import { awsCostExplorerUsageForecastScope, reviewSavedAwsCostExplorerUsageForecast } from '../src/lib/server/aws-cost-explorer-usage-forecast.ts';

type Day = AwsCostExplorerReport['days'][number];
const connectionId = '3a7fdc6a-a39a-4752-97d8-5918cb9f34d4';
const connection = {id:connectionId,label:'AWS payer',status:'active'};
const service = (service:string,amount:string,currency='USD') => ({service,amount,currency});
const typed = (serviceName:string,usageType:string,amount:string,currency='USD') =>
  ({...service(serviceName,amount,currency),usageType});
const day = (date:string,amounts:Day['amounts']):Day => ({date,amounts,estimated:false});
const marchDay = (number:number) => '2024-03-' + String(number).padStart(2,'0');
const march = (amounts:string[]) => amounts.map((amount,index)=>day(marchDay(index+1),[service('Compute',amount)]));
const now = new Date('2024-03-04T00:01:00.000Z');
const capture = (days:Day[], overrides:Partial<AwsCostExplorerReport & {observedAt:string}> = {}) => ({
  connection,available:true,
  report:{from:'2024-03-01',to:'2024-03-03',grouping:'usage-service' as const,requestCount:1,observedAt:'2024-03-04T00:00:00.000Z',days,...overrides}
});
const review = reviewSavedAwsCostExplorerUsageForecast;

test('projects the UTC month from contiguous native Usage costs',()=>{
  assert.deepEqual(review(capture(march(['1','2','4'])),now),{
    source:'aws-cost-explorer-primary-usage',method:'utc-daily-mean',observedAt:'2024-03-04T00:00:00.000Z',
    from:'2024-03-01',to:'2024-03-03',periodStart:'2024-03-01',periodEnd:'2024-04-01',
    rows:[{currency:'USD',status:'ready',projection:{
      observedDays:3,observedThrough:'2024-03-03',observedAmount:'7',
      monthEndAmount:'72.333333333333333333',lowerAmount:'35',upperAmount:'119'
    },backtest:null}]
  });
});

test('adds exact typed group amounts including a blank usage type, preserving explicit zero and small amounts',()=>{
  const days = ['0','0','0.000000000000000001'].map((amount,index)=>day(marchDay(index+1),[
    typed('Compute','Hours','0'),typed('Compute','',amount),typed('Storage','Bytes','0','JPY')
  ]));
  const result = review(capture(days,{grouping:'usage-service-type'}),now);
  assert.deepEqual(result?.rows,[
    {currency:'JPY',status:'ready',projection:{observedDays:3,observedThrough:'2024-03-03',observedAmount:'0',
      monthEndAmount:'0',lowerAmount:'0',upperAmount:'0'},backtest:null},
    {currency:'USD',status:'ready',projection:{observedDays:3,observedThrough:'2024-03-03',observedAmount:'0.000000000000000001',
      monthEndAmount:'0.00000000000000001',lowerAmount:'0.000000000000000001',upperAmount:'0.000000000000000029'},backtest:null}
  ]);
});

test('keeps both ends of the decimal when combining the largest supported whole and fractional input scales',()=>{
  const whole = '1'+'0'.repeat(223);
  const fraction = '0.'+'0'.repeat(220)+'1';
  const days = [1,2,3].map(number=>day(marchDay(number),[service('Compute',whole),service('Storage',fraction)]));
  const projection = review(capture(days),now)?.rows[0]?.projection;
  const fullMonthAmount = '31'+'0'.repeat(223)+'.'+'0'.repeat(219)+'31';
  assert.deepEqual(projection,{
    observedDays:3,observedThrough:'2024-03-03',observedAmount:'3'+'0'.repeat(223)+'.'+'0'.repeat(220)+'3',
    monthEndAmount:fullMonthAmount,lowerAmount:fullMonthAmount,upperAmount:fullMonthAmount
  });
});

test('allows up to three closed days beyond the last complete day for an estimated suffix and the end of the request',()=>{
  const complete = march(['1','2','4']);
  const estimated = [4,5].map(number=>({date:marchDay(number),estimated:true,amounts:[]}));
  const saved = capture([...complete,...estimated],{to:'2024-03-05',observedAt:'2024-03-06T19:00:00.000Z'});
  assert.equal(review(saved,new Date('2024-03-06T23:59:59.999Z'))?.rows[0]?.status,'ready');
  const available = review(saved,new Date('2024-03-07T00:00:00.000Z'))?.rows[0];
  assert.equal(available?.status,'ready');
  assert.equal(available?.projection?.observedThrough,'2024-03-03');
  const stale = review(saved,new Date('2024-03-08T00:00:00.000Z'))?.rows[0];
  assert.equal(stale?.status,'stale');
  assert.equal(stale?.projection,null);
});

test('requires three complete days even when the requested estimated tail is within the freshness limit',()=>{
  const days = march(['0','0']);
  const result = review(capture([...days,{date:'2024-03-03',estimated:true,amounts:[]}]),now);
  assert.deepEqual(result?.rows,[{currency:'USD',status:'shortHistory',projection:null,backtest:null}]);
});

test('never trims a gap, duplicate, unknown estimate, or malformed group within the requested evidence',()=>{
  const [first,second,third] = march(['1','2','4']) as [Day,Day,Day];
  const cases:Day[][] = [
    [first,third],
    [first,second],
    [first,second,second,third],
    [first,second,third,third],
    [first,{...second,estimated:true},third],
    [first,second,{...third,estimated:null}],
    [first,second,{...third,amounts:[]}],
    [first,second,{...third,missingServices:['Storage']}],
    [first,second,{...third,amounts:[service('Compute','2'),service('Compute','3','EUR')]}],
    [first,second,{...third,amounts:[service('Compute','NaN')]}]
  ];
  for (const days of cases) {
    const row = review(capture(days),now)?.rows.find(item=>item.currency==='USD');
    assert.deepEqual(row,{currency:'USD',status:'missingEvidence',projection:null,backtest:null},JSON.stringify(days));
  }
  assert.equal(review(capture([second,third],{from:'2024-03-02'}),now)?.rows[0]?.status,'missingEvidence');
});

test('requires explicit daily coverage independently for each currency',()=>{
  const days = march(['1','2','4']).map((value,index)=>index===1
    ? value : {...value,amounts:[...value.amounts,service('Storage','0','EUR')]});
  const result = review(capture(days),now);
  assert.deepEqual(result?.rows.map(row=>[row.currency,row.status]),[['EUR','missingEvidence'],['USD','ready']]);
});

test('rejects a negative raw typed amount only in the affected currency even when the service and currency subtotals are positive',()=>{
  const days = [1,2,3].map(number=>day(marchDay(number),[
    typed('Compute','Hours','10'),typed('Compute','Reserved',number===2?'-0.000000000000000001':'-0'),typed('Storage','Bytes','1','EUR')
  ]));
  const result = review(capture(days,{grouping:'usage-service-type'}),now);
  assert.deepEqual(result?.rows.map(row=>[row.currency,row.status,row.projection?.observedAmount]),
    [['EUR','ready','3'],['USD','adjustment',undefined]]);
});

const february = Array.from({length:29},(_,index)=>day('2024-02-'+String(index+1).padStart(2,'0'),[
  service('Compute',index<22?'2':'5'),service('Storage','0','EUR')
]));

test('replays the previous leap month at seven days remaining even after the current projection goes stale',()=>{
  const current = march(['1','2','4']).map(value=>({...value,amounts:[...value.amounts,service('Storage','0','EUR')]}));
  const saved = capture([...february,...current],{from:'2024-02-01'});
  const result = review(saved,new Date('2024-03-08T00:00:00.000Z'));
  assert.deepEqual(result?.rows,[
    {currency:'EUR',status:'stale',projection:null,backtest:{
      periodStart:'2024-02-01',periodEnd:'2024-03-01',forecastDate:'2024-02-23',
      forecastAmount:'0',actualAmount:'0',absoluteError:'0'
    }},
    {currency:'USD',status:'stale',projection:null,backtest:{
      periodStart:'2024-02-01',periodEnd:'2024-03-01',forecastDate:'2024-02-23',
      forecastAmount:'58',actualAmount:'79',absoluteError:'21'
    }}
  ]);
});

test('requires nonestimated, gap-free previous-month actuals in the replay currency',()=>{
  const leapDay = february.at(-1)!;
  const cases = [[],[{...leapDay,estimated:true}],[leapDay,leapDay],
    [{...leapDay,amounts:[service('Compute','-1'),service('Storage','0','EUR')]}]];
  for (const rows of cases) {
    const result = review(capture([...february.slice(0,-1),...rows,...march(['1','2','4'])],{from:'2024-02-01'}),now);
    const usd = result?.rows.find(row=>row.currency==='USD');
    assert.equal(usd?.status,'ready');
    assert.equal(usd?.backtest,null);
  }
  const result = review(capture([...february.slice(0,-1),day('2024-02-29',[service('Compute','5')]),...march(['1','2','4'])],
    {from:'2024-02-01'}),now);
  assert.equal(result?.rows.find(row=>row.currency==='EUR')?.backtest,null);
  assert.equal(result?.rows.find(row=>row.currency==='USD')?.backtest?.actualAmount,'79');
});

test('chooses the new UTC month at midnight and can still replay the month just closed',()=>{
  const saved = capture(february,{from:'2024-02-01',to:'2024-02-29',observedAt:'2024-03-01T00:00:00.000Z'});
  const result = review(saved,new Date('2024-03-01T00:00:00.000Z'));
  assert.equal(result?.periodStart,'2024-03-01');
  assert.equal(result?.rows[1]?.status,'shortHistory');
  assert.equal(result?.rows[1]?.backtest?.actualAmount,'79');
});

test('keeps previous-only history eligible for replay after its current projection goes stale',()=>{
  const saved = capture(february,{from:'2024-02-01',to:'2024-02-29',observedAt:'2024-03-01T00:00:00.000Z'});
  const result = review(saved,new Date('2024-03-05T00:00:00.000Z'));
  assert.deepEqual(result?.rows.map(row=>[row.currency,row.status,row.projection,row.backtest?.actualAmount]),[
    ['EUR','stale',null,'0'],['USD','stale',null,'79']
  ]);
});

test('accepts only the active saved Usage scope with chronological timestamps and valid requested bounds',()=>{
  const days = march(['1','2','4']);
  const saved = capture(days);
  assert.equal(review(null,now),null);
  for (const candidate of [
    {...saved,available:false,connection:{...connection,status:'paused'}},
    {...saved,report:null},
    capture(days,{grouping:'total'}),
    capture(days,{grouping:'service'}),
    capture(days,{observedAt:'2024-03-04'}),
    capture(days,{observedAt:'2024-03-03T15:00:00.000Z'}),
    capture(days,{observedAt:'2024-03-04T01:00:00.000Z'}),
    capture(days,{observedAt:'2024-03-04T00:01:00.000000001Z'}),
    capture(days,{from:'2024-03-04'}),
    capture(days,{from:'2024-02-30'}),
    capture(days,{from:'2024-01-01'}),
    capture([...days,day('2024-02-29',[service('Compute','2')])]),
    capture([...days,day('2024-03-04',[service('Compute','2')])])
  ]) assert.equal(review(candidate,now),null,JSON.stringify(candidate));
  assert.equal(review(saved,new Date('invalid')),null);
  assert.equal(review(saved,new Date('+010000-01-01T00:00:00.000Z')),null);
  assert.ok(awsCostExplorerUsageForecastScope.safeParse({connectionId}).success);
  assert.equal(awsCostExplorerUsageForecastScope.safeParse({connectionId:'invalid'}).success,false);
  assert.equal(awsCostExplorerUsageForecastScope.safeParse({connectionId,date:'2024-03-01'}).success,false);
});
