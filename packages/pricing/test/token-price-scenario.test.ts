import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareTokenPriceScenarios } from '../src/token-price-scenario.ts';

test('token price scenarios compare exact per-token amounts for the two usage categories', () => {
  const baseline = {
    prompt: { count: '3000000', price: '0.000000010000000000001' },
    completion: { count: '1900000', price: '0.00000005' }
  };
  const alternative = {
    prompt: { count: '3000000', price: '0.000000005' },
    completion: { count: '2000000', price: '0.00000001' }
  };
  assert.deepEqual(compareTokenPriceScenarios(baseline, alternative), {
    baseline: { prompt: '0.030000000000003', completion: '0.095', total: '0.125000000000003' },
    scenario: { prompt: '0.015', completion: '0.02', total: '0.035' },
    delta: '-0.090000000000003'
  });
});

test('token price scenarios preserve zero and reject fractional counts, missing values and negative rates', () => {
  const zero = { prompt: { count: '0', price: '0.001' }, completion: { count: '999', price: '0' } };
  assert.deepEqual(compareTokenPriceScenarios(zero, zero), {
    baseline: { prompt: '0', completion: '0', total: '0' },
    scenario: { prompt: '0', completion: '0', total: '0' }, delta: '0'
  });
  for (const count of ['', '-1', '1.5', '1e3', '1'.repeat(31)]) {
    assert.throws(() => compareTokenPriceScenarios({ ...zero, prompt: { count, price: '0.001' } }, zero), RangeError);
  }
  for (const price of ['', '-0.1', '0.'+'0'.repeat(100)+'1']) {
    assert.throws(() => compareTokenPriceScenarios({ ...zero, prompt: { count: '1', price } }, zero), RangeError);
  }
});
