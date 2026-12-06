import assert from 'node:assert/strict';
import test from 'node:test';
import { neonComputeQuote, type NeonComputeQuote } from '../src/lib/server/neon-compute-quote.ts';
import {
  neonComputeCycleForecast, scoreNeonComputeCycleForecast, type NeonCycleBoundary
} from '../src/lib/server/neon-compute-cycle-model.ts';

const periodStart = '2026-11-28T00:00:00.000Z';
const periodEnd = '2026-12-08T00:00:00.000Z';
const now = new Date('2026-12-05T12:00:00.000Z');
const quoteAt = '2026-12-05T10:00:00.000Z';
const boundary = {periodStart,periodEnd,evidenceAt:quoteAt};
const day = 86_400_000;
const date = (offset:number) => new Date(Date.parse(periodStart) + offset * day).toISOString().slice(0,10);
const usd = (amount:string) => ({amount,currency:'USD'});
const usage = ['0','3600','7200','10800','14400','18000','21600'];

function quote(seconds = usage,closed = false) {
  const projects = ['a','b'].map(id=>({
    id,daily:seconds.map((value,index)=>({date:date(index),cuSeconds:id === 'a' ? value : '0'}))
  }));
  return neonComputeQuote({state:'ready',plan:'launch',periodStart,periodEnd:closed ? periodEnd : null,projects},
    {start:date(0),end:date(seconds.length)},closed ? periodEnd : quoteAt);
}
function projection(input = quote()) {
  const result = neonComputeCycleForecast(input,boundary,now);
  assert.equal(result.state,'ready');
  return result;
}

test('prices observed, remaining and full native windows at mean usage, with daily extremes as scenarios',()=>{
  const result = projection();
  assert.deepEqual({
    observedStart:result.observedStart,observedEnd:result.observedEnd,periodStart:result.periodStart,periodEnd:result.periodEnd,
    observedDays:result.observedDays,remainingDays:result.remainingDays,
    observed:result.observed,remaining:result.remaining,forecast:result.forecast,scenarioRange:result.scenarioRange
  },{
    observedStart:'2026-11-28',observedEnd:'2026-12-05',periodStart,periodEnd,observedDays:7,remainingDays:3,
    observed:usd('2.226'),remaining:usd('0.954'),forecast:usd('3.18'),scenarioRange:{low:usd('2.226'),high:usd('4.134')}
  });
  assert.equal(result.quoteObservedAt,quoteAt);
  assert.equal(result.issuedAt,now.toISOString());
  assert.deepEqual(result.projectIds,['a','b']);
});

test('preserves explicit zero and large exact CU-seconds through the final USD conversion',()=>{
  const zeros = projection(quote(Array(7).fill('0')));
  assert.deepEqual([zeros.observed,zeros.remaining,zeros.forecast],[usd('0'),usd('0'),usd('0')]);
  // 9007199254740993 CU-hours on each of seven observed days.
  const large = projection(quote(Array(7).fill('32425917317067574800')));
  assert.deepEqual(large.forecast,usd('9547631210025452.58'));
  const tiny = projection(quote(['1','0','0','0','0','0','0']));
  assert.deepEqual(tiny.forecast,usd('0.000042063492063492'));
  assert.deepEqual(tiny.remaining,usd('0.000012619047619048'));
});

test('requires a current midnight term and fresh corroborating evidence',()=>{
  const input = quote();
  const examples: [NeonComputeQuote,NeonCycleBoundary|null,Date,string][] = [
    [input,null,now,'unconfirmed_boundary'],
    [input,{...boundary,periodStart:'2026-11-28T00:00:00.000001Z'},now,'unconfirmed_boundary'],
    [input,{...boundary,periodStart:'2026-11-27T00:00:00.000Z'},now,'unconfirmed_boundary'],
    [input,{...boundary,periodEnd:'2026-12-08T00:00:00.000001Z'},now,'unconfirmed_boundary'],
    [input,{...boundary,periodEnd:date(7)+'T00:00:00.000Z'},now,'unconfirmed_boundary'],
    [{...input,periodEnd},boundary,now,'unconfirmed_boundary'],
    [input,{...boundary,evidenceAt:'2026-12-05T09:59:59.999Z'},new Date(quoteAt),'stale_evidence'],
    [input,{...boundary,evidenceAt:'2026-12-05T12:00:00.001Z'},now,'stale_evidence'],
    [input,boundary,new Date(now.getTime()+1),'stale_evidence'],
    [{...input,observedAt:'2026-12-04T23:59:59.999Z'},boundary,now,'stale_evidence']
  ];
  for (const [input,term,clock,reason] of examples) {
    assert.deepEqual(neonComputeCycleForecast(input,term,clock),{state:'unavailable',reason});
  }
});

test('requires seven completed days and complete, ordered daily coverage from the exact term opening',()=>{
  const input = quote();
  const missing = {...input,daily:input.daily.slice(1)};
  const duplicated = {...input,daily:[input.daily[1]!,...input.daily.slice(1)]};
  const reversed = {...input,daily:[...input.daily].reverse()};
  for (const invalid of [missing,duplicated,reversed,{...input,start:date(1)},{...input,end:date(6)}]) {
    assert.deepEqual(neonComputeCycleForecast(invalid,boundary,now),{state:'unavailable',reason:'incomplete_history'});
  }
  const early = new Date('2026-12-04T12:00:00.000Z');
  assert.deepEqual(neonComputeCycleForecast({...quote(usage.slice(1)),observedAt:early.toISOString()},
    {...boundary,evidenceAt:early.toISOString()},early),{state:'unavailable',reason:'insufficient_days'});
});

test('scores a frozen issued estimate against a later complete term on the same plan, rate and exact project set',()=>{
  const issued = projection();
  const closed = quote([...usage,'0','0','0'],true);
  const outcome = {...closed,projects:[...closed.projects].reverse()};
  assert.deepEqual(scoreNeonComputeCycleForecast(issued,outcome),{
    periodStart,periodEnd,issuedAt:now.toISOString(),observedAt:periodEnd,
    predicted:usd('3.18'),actual:usd('2.226'),absoluteError:usd('0.954')
  });
  for (const changed of [
    {...closed,plan:'scale' as const},{...closed,periodStart:date(1)+'T00:00:00.000Z'},{...closed,periodEnd:null},
    {...closed,start:date(1)},{...closed,end:date(9)},{...closed,daily:closed.daily.slice(1)},
    {...closed,observedAt:'2026-12-07T23:59:59.999Z'},
    {...closed,projects:[closed.projects[0]!,{...closed.projects[1]!,id:'c'}]},
    {...closed,rate:{...closed.rate,amount:'0.2'}},{...closed,rate:{...closed.rate,effectiveDate:date(0)}}
  ]) assert.equal(scoreNeonComputeCycleForecast(issued,changed),null);
  assert.equal(scoreNeonComputeCycleForecast({...issued,issuedAt:periodEnd},closed),null);
});
