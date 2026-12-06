import assert from 'node:assert/strict';
import test from 'node:test';
import { neonTransferQuote } from '../src/lib/server/neon-transfer-quote.ts';
import { neonTransferForecast, neonTransferBacktest } from '../src/lib/server/neon-transfer-forecast-model.ts';

const periodStart = '2024-02-22T00:00:00.000Z';
const periodEnd = '2024-03-03T00:00:00.000Z';
const now = new Date('2024-03-01T12:00:00.000Z');
const observedAt = '2024-03-01T09:30:00.000Z';
const boundary = {periodStart,periodEnd,evidenceAt:'2024-03-01T10:00:00.000Z'};
const closedNow = new Date(periodEnd);
const day = 86_400_000;
const date = (i:number)=>new Date(Date.parse(periodStart) + day * i).toISOString().slice(0,10);
const usd = (amount:string)=>({amount,currency:'USD'});
const gb = (n:number)=>String(BigInt(n) * 1_000_000_000n);
const usage = [200,0,40,40,40,40,40,80].map(gb);
const zeros = (length:number)=>Array<string>(length).fill('0');

function quote(series:Record<string,(string|null)[]> = {alpha:usage},closed = false) {
  const projects = Object.entries(series).map(([id,rows])=>({id,daily:rows.map((publicBytes,i)=>({
    date:date(i),cuSeconds:null,storage:{},transfer:{publicBytes,privateBytes:'9007199254740993'}
  }))}));
  return neonTransferQuote({state:'ready',plan:'scale',periodStart,periodEnd:closed ? periodEnd : null,projects},
    {start:date(0),end:date(projects[0]!.daily.length)},closed ? periodEnd : observedAt)!;
}

test('uses only the trailing week for daily rates and all observed days for each allowance, across leap day',()=>{
  const result = neonTransferForecast(quote({alpha:usage,beta:zeros(8)}),boundary,now);
  assert.equal(result.state,'ready');
  assert.deepEqual({...result,projects:undefined},{
    state:'ready',method:'neon_public_transfer_trailing_seven_day_mean_v1',periodStart,periodEnd,
    observedAt,boundaryEvidenceAt:boundary.evidenceAt,observedStart:'2024-02-22',observedEnd:'2024-03-01',
    observedDays:8,remainingDays:2,sampleDays:7,allowanceBytes:gb(500),rate:usd('0.09'),
    rateCheckedOn:'2026-12-06',rateSourceUrl:'https://neon.com/docs/introduction/plans#public-network-transfer',
    projectedOverage:usd('5.4'),projects:undefined
  });
  assert.deepEqual(result.projects[0],{id:'alpha',state:'ready',observedBytes:gb(480),remainingAllowanceBytes:gb(20),
    utilizationPercent:'96',dailyMeanBytes:gb(40),predictedExceedDate:'2024-03-01',observedExceedDate:null,
    dateRange:{earliest:'2024-03-01',latest:null},projectedOverage:usd('5.4'),overageRange:{low:usd('0'),high:usd('12.6')}});
  assert.deepEqual(result.projects[1],{id:'beta',state:'ready',observedBytes:'0',remainingAllowanceBytes:gb(500),
    utilizationPercent:'0',dailyMeanBytes:'0',predictedExceedDate:null,observedExceedDate:null,
    dateRange:{earliest:null,latest:null},projectedOverage:usd('0'),overageRange:{low:usd('0'),high:usd('0')}});
});

test('a fractional-byte daily mean crosses only strictly above quota and rounds once per USD result',()=>{
  const exact = ['499999999999',...zeros(6),'1'];
  const result = neonTransferForecast(quote({a:exact,b:exact,c:exact}),boundary,now);
  assert.equal(result.state,'ready');
  const p = result.projects[0]!;
  assert.equal(p.state,'ready');
  assert.equal(p.observedExceedDate,null);
  assert.equal(p.predictedExceedDate,'2024-03-01');
  assert.equal(p.dailyMeanBytes,'0.142857142857142857');
  assert.deepEqual(p.projectedOverage,usd('0.000000000025714286'));
  assert.deepEqual(result.projectedOverage,usd('0.000000000077142857'));
  const touch = neonTransferForecast(quote({a:['499999999991',...Array<string>(7).fill('1')]}),boundary,now);
  assert.equal(touch.state,'ready');
  assert.equal(touch.projects[0]?.state,'ready');
  assert.equal(touch.projects[0].predictedExceedDate,null);
  assert.deepEqual(touch.projectedOverage,usd('0'));
});

test('preserves exact large bytes and the first observed crossing after a day exactly at the quota',()=>{
  const result = neonTransferForecast(quote({a:[gb(500),'9007199254740993',...zeros(6)]}),boundary,now);
  assert.equal(result.state,'ready');
  const p = result.projects[0]!;
  assert.equal(p.state,'ready');
  assert.equal(p.observedBytes,'9007699254740993');
  assert.equal(p.observedExceedDate,'2024-02-23');
  assert.equal(p.predictedExceedDate,'2024-02-23');
  assert.deepEqual(p.dateRange,{earliest:'2024-02-23',latest:'2024-02-23'});
  assert.deepEqual(p.overageRange.low,usd('810647.93292668937'));
});

test('an unreported day withholds its project and the aggregate, and legacy quotes cannot issue a forecast',()=>{
  const input = quote({a:usage,b:[null,...zeros(7)]});
  const result = neonTransferForecast(input,boundary,now);
  assert.equal(result.state,'ready');
  assert.equal(result.projects[0]?.state,'ready');
  assert.deepEqual(result.projects[1],{id:'b',state:'unavailable'});
  assert.equal(result.projectedOverage,null);
  assert.deepEqual(neonTransferForecast({...input,projects:input.projects.map(({publicDailyBytes,...p})=>p)},boundary,now),
    {state:'unavailable',reason:'incomplete_history'});
});

test('requires a current native UTC period and fresh ordered evidence',()=>{
  const input = quote();
  for (const term of [null,{...boundary,periodStart:date(1)+'T00:00:00.000Z'},
    {...boundary,periodEnd:'2024-03-03T00:00:00.000001Z'},{...boundary,periodEnd:date(8)+'T00:00:00.000Z'},
    {...boundary,periodEnd:date(32)+'T00:00:00.000Z'}]) {
    assert.deepEqual(neonTransferForecast(input,term,now),{state:'unavailable',reason:'unconfirmed_boundary'});
  }
  for (const [at,checked] of [[observedAt,'2024-03-01T09:59:59.999Z'],[observedAt,'2024-03-01T12:00:00.001Z'],
    ['2024-03-01T10:00:00.001Z',boundary.evidenceAt],['2024-02-29T23:59:59.999Z',boundary.evidenceAt]]) {
    assert.deepEqual(neonTransferForecast({...input,observedAt:at!},{...boundary,evidenceAt:checked!},now),
      {state:'unavailable',reason:'stale_evidence'});
  }
  const early = new Date(date(6)+'T12:00:00.000Z');
  assert.deepEqual(neonTransferForecast({...quote({a:zeros(6)}),observedAt:early.toISOString()},
    {...boundary,evidenceAt:early.toISOString()},early),{state:'unavailable',reason:'insufficient_days'});
});

test('rejects contradictory or ambiguous quote dates, roster, daily bytes, totals and price terms',()=>{
  const input = quote();
  const p = input.projects[0]!;
  for (const invalid of [{...input,start:date(1)},{...input,end:date(7)},{...input,daily:input.daily.toReversed()},
    {...input,projects:[p,p]},{...input,projects:[{...p,id:'invalid/id'}]},
    {...input,projects:[{...p,publicDailyBytes:p.publicDailyBytes!.slice(1)}]},
    {...input,projects:[{...p,publicDailyBytes:[...zeros(7),'1.5']}]},
    {...input,projects:[{...p,publicDailyBytes:p.publicDailyBytes!.toReversed()}]},
    {...input,publicTransfer:{...input.publicTransfer,expected:1}},
    {...input,projects:[{...p,publicTransfer:{...p.publicTransfer,observedBytes:'999'}}]},
    {...input,publicRate:'0.9'},{...input,publicAllowanceBytes:'500'},{...input,rateSourceUrl:'https://example.org/'}]) {
    assert.deepEqual(neonTransferForecast(invalid,boundary,now),{state:'unavailable',reason:'incomplete_history'});
  }
});

test('replays from exactly the first seven days and classifies hits, misses and false alarms independently',()=>{
  const prefix = Array<string>(7).fill(gb(60));
  const input = quote({a:[...prefix,gb(81),'0','0'],b:[...prefix,...zeros(3)],c:[...zeros(9),gb(501)],
    d:zeros(10),e:[...zeros(9),null]},true);
  const score = neonTransferBacktest(input,closedNow)!;
  assert.equal(score.checkpointDate,'2024-02-29');
  assert.equal(score.sampleDays,7);
  assert.deepEqual(score.projects.map(p=>[p.id,p.predictedExceedDate,p.actualExceedDate,p.absoluteDayError,p.outcome,
    p.predictedOverage,p.actualOverage,p.absoluteCostError]),[
    ['a','2024-03-01','2024-02-29',1,'both_exceeded',usd('9'),usd('0.09'),usd('8.91')],
    ['b','2024-03-01',null,null,'false_alarm',usd('9'),usd('0'),usd('9')],
    ['c',null,'2024-03-02',null,'missed',usd('0'),usd('0.09'),usd('0.09')],
    ['d',null,null,null,'both_within',usd('0'),usd('0'),usd('0')]
  ]);
});

test('malformed stored term values cannot be treated as a native cycle',()=>{
  const invalid = {...quote({a:zeros(10)},true),periodEnd:123} as unknown as ReturnType<typeof quote>;
  assert.equal(neonTransferBacktest(invalid,closedNow),null);
});

test('replay requires complete native dates, a holdout and a nonfuture closing observation',()=>{
  const closed = quote({a:zeros(10)},true);
  for (const invalid of [{...closed,periodEnd:null},{...closed,end:date(9)},{...closed,periodEnd:periodEnd.replace('.000Z','.000001Z')},
    {...closed,observedAt:'2024-03-02T23:59:59.999Z'},{...closed,observedAt:'2024-03-03T00:00:00.001Z'},
    {...quote({a:zeros(7)},true),periodEnd:date(7)+'T00:00:00.000Z'},quote({a:[null,...zeros(9)]},true)]) {
    assert.equal(neonTransferBacktest(invalid,closedNow),null);
  }
  assert.equal(neonTransferBacktest(closed,now),null);
});
