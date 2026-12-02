import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateDailyCostAnomaly, type DailyCostSample } from '../src/index.ts';

const target = '2024-03-03';
const dayMilliseconds = 86_400_000;
const date = (daysAgo: number) => new Date(Date.parse(target) - daysAgo * dayMilliseconds).toISOString().slice(0, 10);
const sample = (daysAgo: number, amount: string | null): DailyCostSample => ({ date: date(daysAgo), amount });
const baseline = (values: Array<string | null>) => values.map((value, index) => sample(index + 3, value));
const stable = (value: string) => baseline(Array<string>(7).fill(value));
const evaluate = (samples: DailyCostSample[], minimumAbsoluteIncrease = '5', minimumRelativeIncreaseBps = 5_000) =>
  evaluateDailyCostAnomaly({ date: target, currency: 'USD', samples, minimumAbsoluteIncrease, minimumRelativeIncreaseBps });

test('uses the 28 UTC days preceding the target across a leap date and leaves other dates out', () => {
  const samples = [
    ...baseline(['10', '10', '10', '10', '10', '10']),
    sample(28, '10'), sample(29, '200'), sample(0, '15'), sample(-1, '1000')
  ];
  assert.deepEqual(evaluate(samples.reverse()), {
    kind: 'spike', reason: 'thresholds_exceeded', date: target, currency: 'USD',
    thresholds: { minimumAbsoluteIncrease: '5', minimumRelativeIncreaseBps: 5000 },
    observed: '15', expected: '10', delta: '5', mad: '0',
    baseline: { start: '2024-02-04', end: target, usableDays: 7 },
    evidence: [{ date: target, amount: '15' }]
  });
});

test('requires seven usable days and distinguishes an absent target from a reported adjustment', () => {
  const incomplete = [...baseline(['10', '10', '10', '10', '10', '10', null, '-2']), sample(0, '15')];
  const result = evaluate(incomplete);
  assert.equal(result.kind, 'unavailable');
  assert.equal(result.reason, 'insufficient_baseline');
  assert.equal(result.baseline.usableDays, 6);
  assert.equal(result.observed, '15');
  assert.equal(result.expected, null);

  assert.equal(evaluate(stable('10')).reason, 'missing_candidate');
  assert.equal(evaluate([...stable('10'), sample(0, null)]).reason, 'missing_candidate');
  const adjustment = evaluate([...stable('10'), sample(0, '-0.75')]);
  assert.equal(adjustment.reason, 'excluded_adjustment');
  assert.equal(adjustment.observed, '-0.75');
});

test('zero MAD uses the combined absolute and relative thresholds', () => {
  const samples = stable('10');
  assert.equal(evaluate([...samples, sample(0, '10')], '0', 0).kind, 'normal');
  assert.equal(evaluate([...samples, sample(0, '14')], '5', 1_000).kind, 'normal');
  assert.equal(evaluate([...samples, sample(0, '14')], '1', 5_000).kind, 'normal');
  assert.equal(evaluate([...samples, sample(0, '15')]).kind, 'spike');
});

test('positive MAD adds a robust threshold without replacing the configured gates', () => {
  const samples = baseline(['2', '4', '6', '8', '10', '12', '14']);
  const below = evaluate([...samples, sample(0, '19.9999999999999999999999999')], '1', 2_500);
  assert.equal(below.kind, 'normal');
  assert.equal(below.expected, '8');
  assert.equal(below.mad, '4');
  assert.equal(evaluate([...samples, sample(0, '20')], '1', 2_500).kind, 'spike');
  assert.equal(evaluate([...samples, sample(0, '20')], '13', 2_500).kind, 'normal');
});

test('requires every comparable baseline amount to be explicitly zero to report new spend', () => {
  const zeros = stable('-0.000');
  assert.equal(evaluate([...zeros, sample(0, '4')]).kind, 'normal');
  assert.equal(evaluate([...zeros, sample(0, '5')]).kind, 'new_spend');
  assert.equal(evaluate([...zeros.slice(1), sample(10, null), sample(0, '5')]).kind, 'unavailable');

  const earlierSpend = [...zeros.slice(1), sample(10, '1')];
  const result = evaluate([...earlierSpend, sample(0, '5')]);
  assert.equal(result.kind, 'spike');
  assert.equal(result.expected, '0');
});

test('classifies a consecutive rise once and excludes the three evidence days from the shared baseline', () => {
  const samples = stable('10');
  const trend = [sample(2, '11'), sample(1, '13'), sample(0, '15')];
  const result = evaluate([...samples, ...trend]);
  assert.equal(result.kind, 'sustained_increase');
  assert.equal(result.reason, 'consecutive_increases');
  assert.equal(result.expected, '10');
  assert.equal(result.delta, '5');
  assert.deepEqual(result.baseline, { start: '2024-02-04', end: '2024-03-01', usableDays: 7 });
  assert.deepEqual(result.evidence, trend);

  const plateau = [sample(2, '15'), sample(1, '15'), sample(0, '15')];
  assert.equal(evaluate([...samples, ...plateau]).kind, 'sustained_increase');
  const firstSpend = [sample(2, '1'), sample(1, '2'), sample(0, '5')];
  assert.equal(evaluate([...stable('0'), ...firstSpend]).kind, 'sustained_increase');
});

test('a gap, downward step, or insufficient pre-run history cannot confirm sustained increase', () => {
  const samples = stable('10');
  assert.equal(evaluate([...samples, sample(2, '11'), sample(1, null), sample(0, '15')]).kind, 'spike');
  assert.equal(evaluate([...samples, sample(2, '13'), sample(1, '12'), sample(0, '15')]).kind, 'spike');
  assert.equal(evaluate([...samples.slice(1), sample(2, '11'), sample(1, '13'), sample(0, '15')]).kind, 'spike');
});

test('preserves exact midpoints, deviations and transitions above safe integer and display precision', () => {
  const prefix = '9007199254740993.000000000000000000000000';
  const samples = baseline([prefix + '3', prefix + '3', prefix + '3', prefix + '3',
    prefix + '5', prefix + '5', prefix + '5', prefix + '5']);
  const result = evaluate([...samples, sample(0, prefix + '7')], '0.0000000000000000000000003', 0);
  assert.equal(result.expected, prefix + '4');
  assert.equal(result.delta, '0.0000000000000000000000003');
  assert.equal(result.mad, '0.0000000000000000000000001');
  assert.equal(result.kind, 'spike');
});

test('rejects duplicate revisions, malformed UTC dates, and invalid thresholds', () => {
  assert.throws(() => evaluate([sample(0, '1'), sample(0, '2')]), /duplicate_daily_sample/);
  assert.throws(() => evaluate([{ date: '2024-02-30', amount: '1' }]), /invalid_date/);
  assert.throws(() => evaluate([{ date: '2024-03-03T00:00:00.000Z', amount: '1' }]), /invalid_date/);
  assert.throws(() => evaluate([{ date: '+010000-01-01', amount: '1' }]), /invalid_date/);
  assert.throws(() => evaluate([sample(0, '1e2')]), /invalid_decimal/);
  assert.throws(() => evaluate([], '-0.1'), /invalid_threshold/);
  assert.throws(() => evaluate([], '1', 0.5), /invalid_threshold/);
  assert.throws(() => evaluateDailyCostAnomaly({
    date: target, currency: 'USD\n', samples: [], minimumAbsoluteIncrease: '1', minimumRelativeIncreaseBps: 0
  }), /invalid_currency/);
});

test('keeps an exact even median and deviation at the maximum input scale', () => {
  const prefix = '0.' + '0'.repeat(509);
  const samples = baseline(['1', '1', '1', '1', '2', '2', '2', '2'].map(digit => prefix + digit));
  const result = evaluate([...samples, sample(0, prefix + '3')], '0', 10_000);
  assert.equal(result.expected, prefix + '15');
  assert.equal(result.mad, prefix + '05');
  assert.equal(result.delta, prefix + '15');
  assert.equal(result.kind, 'spike');
  assert.equal(evaluate([...samples, sample(0, prefix + '3')], '0', 10_001).kind, 'normal');
});
