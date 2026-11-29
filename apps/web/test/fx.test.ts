import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { addDisplayConversions, parseFxRate, rateDateFor } from '../src/lib/server/fx.ts';

test('accepts a positive, exact dated rate and rejects invalid pairs, dates, and sources', () => {
  const input = { base: 'USD', quote: 'JPY', date: '2026-11-28', rate: '150.25000', source: 'Reference rate' };
  assert.deepEqual(parseFxRate(input), { ...input, rate: '150.25' });
  assert.equal(parseFxRate({ ...input, quote: 'USD' }), null);
  assert.equal(parseFxRate({ ...input, quote: 'ZZZ' }), null);
  assert.equal(parseFxRate({ ...input, rate: '0.00' }), null);
  assert.equal(parseFxRate({ ...input, rate: '1e3' }), null);
  assert.equal(parseFxRate({ ...input, date: '2026-02-30' }), null);
  assert.equal(parseFxRate({ ...input, source: '    ' }), null);
});

test('uses the last day of an ended period and the snapshot date for a period still in progress', () => {
  assert.equal(rateDateFor({ observedAt: '2026-11-29T00:00:01.000Z', periodEnd: '2026-11-29T00:00:00.000Z' }), '2026-11-28');
  assert.equal(rateDateFor({ observedAt: '2026-11-27T00:00:01.000Z', periodEnd: '2026-12-01T00:00:00.000Z' }), '2026-11-27');
});

test('fetches a direct rate on or before the observation, with provenance, and preserves source money', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/0006_fx_rates.sql', import.meta.url), 'utf8'));
    sqlite.exec(`INSERT INTO fx_rates (base_currency, quote_currency, rate_date, rate, source) VALUES
      ('USD', 'JPY', '2026-11-25', '150.125', 'Earlier USD rate'),
      ('USD', 'JPY', '2026-11-29', '800', 'Future USD rate'),
      ('EUR', 'JPY', '2026-11-28', '160.25', 'Same-day EUR rate')`);
    const db = {
      prepare(sql: string) {
        return { bind(...values: string[]) { return { all: async () => ({ results: sqlite.prepare(sql).all(...values) }) }; } };
      }
    };
    const observedAt = '2026-11-28T12:00:00.000Z';
    const [usd, eur, jpy, krw] = await addDisplayConversions(db, [
      { currency: 'USD', value: '9007199254740993.125', observedAt, periodEnd: null },
      { currency: 'EUR', value: '-3.02', observedAt, periodEnd: null },
      { currency: 'JPY', value: '500', observedAt, periodEnd: null },
      { currency: 'KRW', value: '300', observedAt, periodEnd: null }
    ], 'JPY');
    assert.equal(usd.value, '9007199254740993.125');
    assert.equal(usd.displayConversion?.reason, 'prior_rate');
    assert.equal(usd.displayConversion?.rate?.source, 'Earlier USD rate');
    assert.equal(usd.displayConversion?.converted?.amount, '1352205788117991592.890625');
    assert.equal(eur.displayConversion?.reason, 'exact_date');
    assert.equal(eur.displayConversion?.converted?.amount, '-483.955');
    assert.equal(jpy.displayConversion, undefined);
    assert.equal(krw.displayConversion?.reason, 'missing_rate');
  } finally {
    sqlite.close();
  }
});
