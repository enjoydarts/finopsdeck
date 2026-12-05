import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pacificDay } from '../src/time.ts';

test('Pacific calendar retains historic sub-hour offsets on either side of standard-time adoption', () => {
  assert.deepEqual(pacificDay('1883-11-18'),{
    date:'1883-11-18',periodStart:'1883-11-18T07:52:58.000Z',periodEnd:'1883-11-19T08:00:00.000Z'
  });
});
