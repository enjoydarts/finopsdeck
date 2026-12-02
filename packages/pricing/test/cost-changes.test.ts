import assert from 'node:assert/strict';
import test from 'node:test';
import { compareCostChanges, compareNativeCostChanges, getCostChangeWindows, type CostChangeReading } from '../src/cost-changes.ts';

const windows = {
  previous: { start: '2026-11-29', end: '2026-11-30' },
  current: { start: '2026-11-30', end: '2026-12-01' }
};

test('rolling day and week compare closed UTC days across year boundaries', () => {
  const cutoff = new Date('2027-01-02T00:05:00+09:00');
  assert.deepEqual(getCostChangeWindows('day', cutoff), {
    previous: { start: '2026-12-30', end: '2026-12-31' }, current: { start: '2026-12-31', end: '2027-01-01' }
  });
  assert.deepEqual(getCostChangeWindows('week', cutoff), {
    previous: { start: '2026-12-18', end: '2026-12-25' }, current: { start: '2026-12-25', end: '2027-01-01' }
  });
});

test('monthly windows respect leap days, unequal months and first-day cutoffs', () => {
  assert.equal(getCostChangeWindows('monthToDate', new Date('2026-05-01T23:59Z')), null);
  assert.deepEqual(getCostChangeWindows('monthToDate', new Date('2024-03-31')), {
    previous: { start: '2024-02-01', end: '2024-03-01' }, current: { start: '2024-03-01', end: '2024-03-30' }
  });
  assert.deepEqual(getCostChangeWindows('monthToDate', new Date('2026-01-04')), {
    previous: { start: '2025-12-01', end: '2025-12-04' }, current: { start: '2026-01-01', end: '2026-01-04' }
  });
  assert.deepEqual(getCostChangeWindows('month', new Date('2027-01-15')), {
    previous: { start: '2026-11-01', end: '2026-12-01' }, current: { start: '2026-12-01', end: '2027-01-01' }
  });
});

test('a delayed month-to-date cutoff only limits days in the current UTC month', () => {
  assert.equal(getCostChangeWindows('monthToDate', new Date('2026-12-02T00:10:00+09:00'), 2), null);
  assert.equal(getCostChangeWindows('monthToDate', new Date('2026-12-03T23:59Z'), 2), null);
  assert.deepEqual(getCostChangeWindows('monthToDate', new Date('2026-12-04T00:00Z'), 2), {
    previous: { start: '2026-11-01', end: '2026-11-02' }, current: { start: '2026-12-01', end: '2026-12-02' }
  });
  assert.deepEqual(getCostChangeWindows('monthToDate', new Date('2024-03-31T23:59Z'), 2), {
    previous: { start: '2024-02-01', end: '2024-02-29' }, current: { start: '2024-03-01', end: '2024-03-29' }
  });
  assert.deepEqual(getCostChangeWindows('monthToDate', new Date('2026-03-31T23:59Z'), 2), {
    previous: { start: '2026-02-01', end: '2026-03-01' }, current: { start: '2026-03-01', end: '2026-03-29' }
  });
  assert.deepEqual(getCostChangeWindows('month', new Date('2026-12-02T00:10:00+09:00'), 2), {
    previous: { start: '2026-09-01', end: '2026-10-01' }, current: { start: '2026-10-01', end: '2026-11-01' }
  });
});

test('reporting lag must be a nonnegative whole number of days', () => {
  for (const lag of [-1,0.5,Number.NaN]) {
    assert.equal(getCostChangeWindows('day',new Date('2026-12-05'),lag),null);
  }
});

function reading(date: string, amount: string, currency = 'USD'): CostChangeReading {
  return { date, currency, amount, projects: [] };
}

test('month overview ratios round once at the final percentage precision and keep large values exact', () => {
  const relative = (previous:string,current:string) => compareNativeCostChanges(windows,[
    reading('2026-11-29',previous),reading('2026-11-30',current)
  ]).comparisons[0]?.relativeChange;
  assert.equal(relative('2000000000000000000','2000099999999999999.9'),'0');
  assert.equal(relative('20000','20001'),'0');
  assert.equal(relative('20000','20003'),'0.0002');
  assert.equal(relative('0.' + '0'.repeat(189) + '1','1' + '0'.repeat(190)),'9'.repeat(380));
});

test('missing or duplicate days withhold only the affected currency, while a recorded zero qualifies', () => {
  const zero = reading('2026-11-29', '0', 'JPY');
  const result = compareCostChanges(windows, [
    reading('2026-11-30', '0', 'JPY'), zero,
    reading('2026-11-29', '10'), reading('2026-11-30', '5'), reading('2026-11-30', '5'),
    reading('2026-11-30', '50', 'EUR'), reading('2026-12-01', '100', 'CHF')
  ]);
  assert.deepEqual(result.gaps, [
    { currency: 'EUR', currentObservedDays: 1, previousObservedDays: 0 },
    { currency: 'USD', currentObservedDays: 0, previousObservedDays: 1 }
  ]);
  assert.deepEqual(result.comparisons.map(row => [row.currency, row.current, row.previous, row.delta]), [['JPY','0','0','0']]);
  assert.deepEqual(compareCostChanges(windows, []), { comparisons: [], gaps: [] });
});

test('daily historical weights and independent partial dimensions reconcile signed totals to the final decimal', () => {
  const readings = [
    { ...reading('2026-11-30','-0.0002'), projects: [{ projectId: 'p', projectName: 'Renamed', weightBps: 3333 }],
      services: [{ id: 's', label: 'Service', amount: '-0.0003' }] },
    { ...reading('2026-11-29','9007199254740993.01'), projects: [{ projectId: 'p', projectName: 'Old', weightBps: 10000 }],
      resources: [{ id: 'r', label: 'Resource', amount: '9007199254740993.01' }] }
  ];
  const row = compareCostChanges(windows, readings).comparisons[0]!;
  assert.deepEqual(row, {
    currency: 'USD', current: '-0.0002', previous: '9007199254740993.01', delta: '-9007199254740993.0102',
    projects: {
      items: [{ id: 'p', label: 'Renamed', current: '-0.00006666', previous: '9007199254740993.01', delta: '-9007199254740993.01006666' }],
      residual: { current: '-0.00013334', previous: '0', delta: '-0.00013334' }
    },
    services: {
      items: [{ id: 's', label: 'Service', current: '-0.0003', previous: '0', delta: '-0.0003' }],
      residual: { current: '0.0001', previous: '9007199254740993.01', delta: '-9007199254740993.0099' }
    },
    resources: {
      items: [{ id: 'r', label: 'Resource', current: '0', previous: '9007199254740993.01', delta: '-9007199254740993.01' }],
      residual: { current: '-0.0002', previous: '0', delta: '-0.0002' }
    }
  });
});

test('a multi-day comparison uses every closed day and merges each dimension by stable ID', () => {
  const result = compareCostChanges({
    previous: { start: '2026-11-15', end: '2026-11-17' }, current: { start: '2026-12-01', end: '2026-12-03' }
  }, [
    reading('2026-11-15','5'), reading('2026-11-16','-5'), reading('2026-11-17','10'),
    { ...reading('2026-12-02','4'), services: [{ id: 'a', label: 'New', amount: '4' }] },
    { ...reading('2026-12-01','3'), services: [{ id: 'a', label: 'Old', amount: '3' }] }
  ]).comparisons[0]!;
  assert.deepEqual(result.services.items, [{ id: 'a', label: 'New', previous: '0', current: '7', delta: '7' }]);
  assert.equal(result.delta, '7');
});
