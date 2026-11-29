import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measurementWindow } from '../src/lib/server/measurement-window.ts';

test('converts inclusive display dates to UTC across daylight-saving changes', () => {
  assert.deepEqual(measurementWindow('2026-03-08', '2026-03-08', 'America/New_York'), {
    from: '2026-03-08T05:00:00.000Z', to: '2026-03-09T04:00:00.000Z'
  });
  assert.deepEqual(measurementWindow('2026-11-01', '2026-11-01', 'America/New_York'), {
    from: '2026-11-01T04:00:00.000Z', to: '2026-11-02T05:00:00.000Z'
  });
});

test('supports either bound, rejects invalid and reversed dates, and preserves skipped days', () => {
  assert.deepEqual(measurementWindow('2026-01-01', null, 'Asia/Tokyo'), { from: '2025-12-31T15:00:00.000Z' });
  assert.deepEqual(measurementWindow(null, '2026-01-01', 'Asia/Tokyo'), { to: '2026-01-01T15:00:00.000Z' });
  assert.deepEqual(measurementWindow(null, null, 'UTC'), {});
  assert.equal(measurementWindow('2026-02-30', null, 'UTC'), null);
  assert.equal(measurementWindow('2026-02-20', '2026-02-10', 'UTC'), null);
  assert.deepEqual(measurementWindow('2011-12-30', '2011-12-30', 'Pacific/Apia'), {
    from: '2011-12-30T10:00:00.000Z', to: '2011-12-30T10:00:00.000Z'
  });
});
