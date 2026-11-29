import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeCsvCell, readPage, parseWindow } from '../src/lib/server/api-format.ts';

test('CSV quotes line breaks and neutralizes spreadsheet formulas while preserving decimal values', () => {
  assert.equal(encodeCsvCell('=SUM(A1:A3)'), '"\'=SUM(A1:A3)"');
  assert.equal(encodeCsvCell('name, "example"'), '"name, ""example"""');
  assert.equal(encodeCsvCell('-3.125', true), '"-3.125"');
});

test('requests accept at most 100 rows and require valid cursors and a bounded window', () => {
  assert.deepEqual(readPage(new URLSearchParams('limit=2&cursor=4')), { offset: 4, limit: 2 });
  assert.equal(readPage(new URLSearchParams('limit=101')), null);
  assert.equal(readPage(new URLSearchParams('cursor=-1')), null);
  assert.deepEqual(parseWindow('2026-10-01', '2026-11-01'), {
    from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z'
  });
  assert.equal(parseWindow('2025-01-01', '2026-11-01'), null);
  assert.equal(parseWindow('2026-02-30', '2026-03-10'), null);
});
