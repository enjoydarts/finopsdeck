import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { addDecimal } from '../../../packages/pricing/src/decimal.ts';
import { neonComputeQuote } from '../src/lib/server/neon-compute-quote.ts';

const observedAt = '2026-12-06T08:00:00.000Z';
const window = {start:'2026-12-03',end:'2026-12-05'};
const period = {periodStart:'2026-12-01T00:00:00.000Z',periodEnd:null};
function project(id: string, first: string, second: string) {
  return {id,daily:[{date:'2026-12-03',cuSeconds:first},{date:'2026-12-04',cuSeconds:second}]};
}

test('Neon Launch uses the public CU-hour price and reconciles daily and project cost', () => {
  const quote = neonComputeQuote({
    state:'ready',plan:'launch',...period,projects:[project('beta','0','1800'),project('alpha','3600','0')]
  },window,observedAt);
  equal(quote.method,'neon_compute_public_list_price');
  deepEqual(quote.rate,{
    amount:'0.106',currency:'USD',effectiveDate:'2025-11-03',sourceUrl:'https://neon.com/blog/major-compute-price-reduction-on-neon'
  });
  deepEqual(quote.total,{projectCount:2,cuSeconds:'5400',estimatedCost:{amount:'0.159',currency:'USD'}});
  deepEqual(quote.projects.map(row=>[row.id,row.estimatedCost.amount]),[['alpha','0.106'],['beta','0.053']]);
  deepEqual(quote.daily.map(row=>[row.date,row.estimatedCost.amount]),[['2026-12-03','0.106'],['2026-12-04','0.053']]);
  equal(quote.observedAt,observedAt);
});

test('Neon Scale retains explicit zero and exact large CU-seconds while allocating recurring USD fractions', () => {
  const quote = neonComputeQuote({
    state:'ready',plan:'scale',...period,
    projects:[project('c','1','1'),project('a','0','0'),project('b','9007199254740993','1')]
  },window,observedAt);
  equal(quote.rate.amount,'0.222');
  equal(quote.total.cuSeconds,'9007199254740996');
  deepEqual(quote.projects[0],{id:'a',cuSeconds:'0',estimatedCost:{amount:'0',currency:'USD'}});
  for (const lines of [quote.daily,quote.projects]) {
    equal(lines.reduce((total,line)=>addDecimal(total,line.estimatedCost.amount),'0'),quote.total.estimatedCost.amount);
  }
});
