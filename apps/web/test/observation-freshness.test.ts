import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isStaleObservation, isStaleReferenceRate } from '../src/lib/ui/observation-freshness.ts';

test('marks current readings only after 24 hours', () => {
  const observed = '2026-11-29T09:30:00Z';
  const nextDay = Date.parse('2026-11-30T09:30:00Z');
  assert.equal(isStaleObservation(observed, nextDay), false);
  assert.equal(isStaleObservation(observed, nextDay + 1), true);
});

test('compares reference rates against the historical conversion date with a three-day tolerance', () => {
  const friday = '2026-11-27';
  assert.equal(isStaleReferenceRate(friday, friday), false);
  assert.equal(isStaleReferenceRate(friday, '2026-11-30'), false);
  assert.equal(isStaleReferenceRate(friday, '2026-12-01'), true);
  assert.equal(isStaleReferenceRate(friday), false);
});
