import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openRouterUnitCostDates, summarizeOpenRouterUnitCosts, type OpenRouterUnitCostDay } from '../src/lib/server/openrouter-unit-costs.ts';

const days: OpenRouterUnitCostDay[] = [
  {date:'2026-12-01',amount:'1.250000000000000001',requests:'9007199254740993',prompt:'10',completion:'20'},
  {date:'2026-12-02',amount:'0.25',requests:'7',prompt:'0',completion:'70'}
];

test('OpenRouter unit cost uses aggregate native spend, exact counts and correct token scale', () => {
  assert.deepEqual(summarizeOpenRouterUnitCosts(days),{
    total:'1.500000000000000001',
    perRequest:{quantity:'9007199254741000',value:'0.000000000000000167'},
    perThousandTokens:{quantity:'100',value:'15.00000000000000001'}
  });
});

test('OpenRouter unit cost distinguishes missing spend, missing counts, and explicit zero counts', () => {
  const [day] = days;
  assert.equal(summarizeOpenRouterUnitCosts([{...day!,amount:null}]),null);
  assert.equal(summarizeOpenRouterUnitCosts([]),null);
  assert.deepEqual(summarizeOpenRouterUnitCosts([{...day!,amount:'0',requests:'2',prompt:'0',completion:'0'}]),{
    total:'0',perRequest:{quantity:'2',value:'0'},perThousandTokens:{quantity:'0',value:null}
  });
  assert.deepEqual(summarizeOpenRouterUnitCosts([{...day!,amount:'0.25',requests:null,prompt:'3',completion:'2'}]),{
    total:'0.25',perRequest:null,perThousandTokens:{quantity:'5',value:'50'}
  });
  assert.deepEqual(summarizeOpenRouterUnitCosts([{...day!,amount:'-0.025',requests:'5',prompt:'2',completion:null}]),{
    total:'-0.025',perRequest:{quantity:'5',value:'-0.005'},perThousandTokens:null
  });
});

test('OpenRouter unit cost only accepts at most 31 closed UTC dates', () => {
  const now = new Date('2028-03-01T00:00:00.000Z');
  assert.deepEqual(openRouterUnitCostDates('2028-02-28','2028-02-29',now),['2028-02-28','2028-02-29']);
  assert.equal(openRouterUnitCostDates('2028-01-01','2028-02-01',now),null);
  assert.equal(openRouterUnitCostDates('2028-02-28','2028-03-01',now),null);
  assert.equal(openRouterUnitCostDates('2028-02-29','2028-02-28',now),null);
  assert.equal(openRouterUnitCostDates('2027-02-29','2027-02-29',now),null);
});
