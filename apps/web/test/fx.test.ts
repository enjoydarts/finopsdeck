import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { addDisplayConversions, parseFxRate, rateDateFor } from '../src/lib/server/fx.ts';

function openDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0006_fx_rates', '0011_automatic_fx']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql', import.meta.url), 'utf8'));
  }
  const db = { prepare(sql: string) {
    return { bind(...values: (string | number)[]) {
      return {
        all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
        first: async () => sqlite.prepare(sql).get(...values) ?? null,
        run: async () => sqlite.prepare(sql).run(...values)
      };
    } };
  } } as unknown as D1Database;
  return { sqlite, db };
}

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
  assert.equal(rateDateFor({ observedAt: 'unknown', periodEnd: null }), null);
});

test('fetches a direct rate on or before the observation, with provenance, and preserves source money', async () => {
  const { sqlite, db } = openDatabase();
  try {
    sqlite.exec(`INSERT INTO fx_rates (base_currency, quote_currency, rate_date, rate, source) VALUES
      ('USD', 'JPY', '2026-11-25', '150.125', 'Earlier USD rate'),
      ('USD', 'JPY', '2026-11-29', '800', 'Future USD rate'),
      ('EUR', 'JPY', '2026-11-28', '160.25', 'Same-day EUR rate')`);
    const observedAt = '2026-11-28T12:00:00.000Z';
    const [usd, eur, jpy, krw] = await addDisplayConversions(db, [
      { currency: 'USD', value: '9007199254740993.125', observedAt, periodEnd: null },
      { currency: 'EUR', value: '-3.02', observedAt, periodEnd: null },
      { currency: 'JPY', value: '500', observedAt, periodEnd: null },
      { currency: 'KRW', value: '300', observedAt, periodEnd: null }
    ], 'JPY', { request: async () => new Response(null, { status: 503 }) });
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

const feed = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>European Central Bank</gesmes:name></gesmes:Sender>
  <Cube>
    <Cube time="2026-11-27"><Cube currency="USD" rate="1.25"/><Cube currency="JPY" rate="175"/><Cube currency="GBP" rate="0.8"/></Cube>
    <Cube time="2026-11-26"><Cube currency="USD" rate="1.2"/><Cube currency="JPY" rate="150"/></Cube>
  </Cube>
</gesmes:Envelope>`;
const point = (currency: string, day = '2026-11-28') => ({ currency, value: '2.50', observedAt: day + 'T12:00:00.000Z', periodEnd: null });

test('automatically fetches ECB at display time and uses same-date EUR cross rates during weekends', async () => {
  const { sqlite, db } = openDatabase();
  try {
    let calls = 0;
    const options = {
      now: new Date('2026-11-29T08:00:00.000Z'),
      request: async (url: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(String(url), 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml');
        assert.equal(init?.redirect, 'manual');
        assert.equal(init?.credentials, 'omit');
        calls++;
        return new Response(feed, { headers: { 'Content-Type': 'text/xml' } });
      }
    };
    const [weekend, earlier, missing] = await addDisplayConversions(db, [point('USD'), point('USD', '2026-11-26'), point('HKD')], 'JPY', options);
    assert.equal(weekend.displayConversion?.converted?.amount, '350');
    assert.equal(weekend.displayConversion?.rate?.date, '2026-11-27');
    assert.equal(weekend.displayConversion?.rate?.source, 'European Central Bank (ECB)');
    assert.equal(earlier.displayConversion?.converted?.amount, '312.5');
    assert.equal(earlier.displayConversion?.reason, 'exact_date');
    assert.equal(missing.displayConversion?.reason, 'missing_rate');

    const [euro] = await addDisplayConversions(db, [point('USD')], 'EUR', options);
    assert.equal(euro.displayConversion?.converted?.amount, '2');
    assert.equal(calls, 1);
  } finally {
    sqlite.close();
  }
});

test('failed or malformed refreshes preserve last trusted rates and same-day manual rates take priority', async () => {
  const { sqlite, db } = openDatabase();
  try {
    const now = new Date('2026-11-29T08:00:00.000Z');
    const request = async () => new Response(feed, { headers: { 'Content-Type': 'text/xml' } });
    await addDisplayConversions(db, [point('USD')], 'JPY', { now, request });
    sqlite.exec(`INSERT INTO fx_rates (base_currency, quote_currency, rate_date, rate, source)
      VALUES ('USD','JPY','2026-11-26','500','Historic rate'), ('USD','JPY','2026-11-27','161','Invoice rate')`);
    let calls = 0;
    const retry = { now: new Date('2026-11-29T09:00:00.000Z'), request: async () => {
      calls++;
      return new Response(feed.replace('1.25', '0'), { headers: { 'Content-Type': 'text/xml' } });
    } };
    const [manual] = await addDisplayConversions(db, [point('USD')], 'JPY', retry);
    assert.equal(manual.displayConversion?.rate?.source, 'Invoice rate');
    sqlite.exec("DELETE FROM fx_rates WHERE rate_date = '2026-11-27'");
    const [cached] = await addDisplayConversions(db, [point('USD')], 'JPY', retry);
    assert.equal(cached.displayConversion?.converted?.amount, '350');
    assert.equal(cached.displayConversion?.rate?.date, '2026-11-27');
    assert.equal(calls, 1);
  } finally {
    sqlite.close();
  }
});
