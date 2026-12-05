import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { ProviderError } from '../../../packages/plugin-sdk/src/index.ts';
import { awsS3CatalogUrl, parseAwsS3CatalogQuote, readAwsS3CatalogQuote } from '../src/lib/server/aws-s3-catalog-prices.ts';
import { loadAwsS3CatalogPrices, refreshAwsS3CatalogPrices, runAwsS3CatalogMonitor,
  setAwsS3CatalogMonitor } from '../src/lib/server/aws-s3-catalog-monitor.ts';

const storageSku = 'STORAGEEXAMPLE00';
const requestSku = 'REQUESTEXAMPLE00';
const offerTermCode = 'ABCDEFGHIJ';
const storageTermId = `${storageSku}.${offerTermCode}`;
const firstStorageRate = `${storageTermId}.0000000001`;
const etag = '"example-etag"';
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function term(sku: string, unit: string, bands: [begin: string, end: string, price: string][]) {
  const termId = `${sku}.${offerTermCode}`;
  return {
    [termId]: {
      sku, offerTermCode, effectiveDate: '2026-11-01T00:00:00Z', termAttributes: {},
      priceDimensions: Object.fromEntries(bands.map(([beginRange, endRange, USD], index) => {
        const rateCode = `${termId}.${String(index + 1).padStart(10, '0')}`;
        return [rateCode, { rateCode, beginRange, endRange, unit, pricePerUnit: { USD }, appliesTo: [] }];
      }))
    }
  };
}

function fixture() {
  const region = { regionCode: 'us-east-1', servicecode: 'AmazonS3', locationType: 'AWS Region' };
  return {
    formatVersion: 'v1.0', offerCode: 'AmazonS3', version: '20261129213300', publicationDate: '2026-11-29T21:33:00Z',
    products: {
      [storageSku]: {
        sku: storageSku, productFamily: 'Storage', attributes: {
          ...region, usagetype: 'TimedStorage-ByteHrs', storageClass: 'General Purpose', volumeType: 'Standard'
        }
      },
      [requestSku]: {
        sku: requestSku, productFamily: 'API Request', attributes: {
          ...region, usagetype: 'Requests-Tier2', group: 'S3-API-Tier2'
        }
      }
    },
    terms: { OnDemand: {
      [storageSku]: term(storageSku, 'GB-Mo', [['0', '51200', '0.0230000000'], ['51200', '512000', '0.022'], ['512000', 'Inf', '0.021']]),
      [requestSku]: term(requestSku, 'Requests', [['0', 'Inf', '0.0000004000']])
    } }
  };
}

test('AWS S3 prices preserve exact tier bounds, unit, region, offer version and effective date', () => {
  const data = fixture();
  const quote = parseAwsS3CatalogQuote(encode(data));
  assert.deepEqual([quote.region, quote.version, quote.publishedAt], ['us-east-1', '20261129213300', '2026-11-29T21:33:00.000Z']);
  assert.deepEqual(quote.bands.map(({ measure, sku, unit, begin, end, currency, price, effectiveAt }) =>
    [measure, sku, unit, begin, end, currency, price, effectiveAt]), [
    ['storage', storageSku, 'GB-Mo', '0', '51200', 'USD', '0.023', '2026-11-01T00:00:00.000Z'],
    ['storage', storageSku, 'GB-Mo', '51200', '512000', 'USD', '0.022', '2026-11-01T00:00:00.000Z'],
    ['storage', storageSku, 'GB-Mo', '512000', null, 'USD', '0.021', '2026-11-01T00:00:00.000Z'],
    ['tier2_requests', requestSku, 'Requests', '0', null, 'USD', '0.0000004', '2026-11-01T00:00:00.000Z']
  ]);
  const prices = data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions;
  data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions = Object.fromEntries(Object.entries(prices).reverse());
  assert.deepEqual(parseAwsS3CatalogQuote(encode(data)), quote);
  prices[firstStorageRate]!.pricePerUnit.USD = '0.00000';
  data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions = prices;
  assert.equal(parseAwsS3CatalogQuote(encode(data)).bands[0]?.price, '0');
});

test('AWS S3 prices reject changed scope, inconsistent record identities and invalid tiers', () => {
  const mutations: Array<(data: ReturnType<typeof fixture>) => unknown> = [
    data => { data.offerCode = 'AWSDataTransfer'; },
    data => { data.formatVersion = 'v2.0'; },
    data => { data.products[storageSku].attributes.regionCode = 'us-west-2'; },
    data => { data.products[storageSku].sku = requestSku; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.sku = requestSku; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.effectiveDate = '2026-02-30T00:00:00Z'; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions[firstStorageRate]!.rateCode = 'OTHER'; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions[firstStorageRate]!.unit = 'GB'; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions[firstStorageRate]!.endRange = '51201'; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions[firstStorageRate]!.endRange = '51199'; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions[firstStorageRate]!.pricePerUnit.USD = '-0.01'; },
    data => { data.terms.OnDemand[storageSku][storageTermId]!.priceDimensions[firstStorageRate]!.pricePerUnit.USD = ''; },
    data => { Reflect.deleteProperty(data.terms.OnDemand, requestSku); }
  ];
  for (const mutate of mutations) {
    const data = fixture();
    mutate(data);
    assert.throws(() => parseAwsS3CatalogQuote(encode(data)));
  }
  const duplicate = JSON.stringify(fixture()).replace('"USD":"0.0230000000"', '"USD":"0","USD":"0.023"');
  assert.throws(() => parseAwsS3CatalogQuote(new TextEncoder().encode(duplicate)));
  assert.throws(() => parseAwsS3CatalogQuote(Uint8Array.from([0xc3, 0x28])));
});

test('AWS S3 requests use the single public endpoint and conditionally skip an unchanged body', async () => {
  const result = await readAwsS3CatalogQuote(null, async (url, init) => {
    assert.equal(String(url), 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json');
    assert.equal(String(url), awsS3CatalogUrl);
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'manual');
    assert.ok(init?.signal);
    assert.deepEqual([...new Headers(init?.headers)], [['accept', 'application/json']]);
    return new Response(encode(fixture()), { headers: { etag, 'content-type': 'application/octet-stream' } });
  });
  assert.equal(result.state, 'quoted');
  assert.equal(result.etag, etag);
  assert.deepEqual(await readAwsS3CatalogQuote(etag, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('if-none-match'), etag);
    return new Response(null, { status: 304 });
  }), { state: 'unchanged', etag });
  assert.deepEqual(await readAwsS3CatalogQuote(etag, async () =>
    new Response(null, { status: 304, headers: { etag: 'W/' + etag } })), { state: 'unchanged', etag });
  await assert.rejects(readAwsS3CatalogQuote(etag, async () =>
    new Response(null, { status: 304, headers: { etag: '"other-price-list"' } })), ProviderError);
});

test('AWS S3 requests reject incomplete HTTP responses and cap body size', async () => {
  const responses = [
    new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }),
    new Response(null, { status: 304 }),
    new Response(null, { status: 503 }),
    new Response(JSON.stringify(fixture()), { headers: { 'content-type': 'text/html' } }),
    Response.json(fixture(), { headers: { 'content-range': 'bytes 0-1000/*' } }),
    Response.json(fixture(), { headers: { 'content-length': '1048577' } }),
    new Response(new Uint8Array(1048577), { headers: { 'content-type': 'application/json' } })
  ];
  for (const response of responses) await assert.rejects(readAwsS3CatalogQuote(null, async () => response), ProviderError);
  await assert.rejects(readAwsS3CatalogQuote(null, async () => new Response(null, { status: 429, headers: { 'retry-after': '60' } })),
    (error: unknown) => error instanceof ProviderError && error.code === 'rate_limited' && (error.retryAt ?? 0) > Date.now());
  await assert.rejects(readAwsS3CatalogQuote(null, async () => { throw new DOMException('deadline', 'TimeoutError'); }));
});

function store(sql: DatabaseSync) {
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0133_aws_s3_catalog_prices.sql', import.meta.url), 'utf8'));
  const prepare = (query: string, parameters: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => prepare(query, values),
    first: async () => sql.prepare(query).get(...parameters) ?? null,
    run: async () => ({ meta: { changes: Number(sql.prepare(query).run(...parameters).changes) } })
  });
  return { prepare } as unknown as D1Database;
}

test('AWS S3 price history records changed tiers and preserves source times across a 304 or failed refresh', async () => {
  const sql = new DatabaseSync(':memory:');
  try {
    const db = store(sql);
    let now = Date.parse('2026-12-06T09:00:00Z');
    const clock = () => new Date(now);
    const initial = fixture();
    assert.equal((await loadAwsS3CatalogPrices(db)).current, null);
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(initial, { headers: { etag } }), clock), 'saved');
    const first = await loadAwsS3CatalogPrices(db);
    assert.equal(first.current?.quote.version, initial.version);
    assert.equal(first.before, null);

    now += 300_000;
    assert.equal(await refreshAwsS3CatalogPrices(db, async (_url, options) => {
      assert.equal(new Headers(options?.headers).get('if-none-match'), etag);
      return new Response(null, { status: 304 });
    }, clock), 'unchanged');
    const checked = await loadAwsS3CatalogPrices(db);
    assert.deepEqual(checked.current, first.current);
    assert.equal(checked.checkedAt, clock().toISOString());

    now += 300_000;
    const revised = fixture();
    revised.version = '20261206000000';
    revised.publicationDate = '2026-12-06T00:00:00Z';
    revised.terms.OnDemand[storageSku][storageTermId]!.priceDimensions[firstStorageRate]!.pricePerUnit.USD = '0.033';
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(revised), clock), 'saved');
    const changed = await loadAwsS3CatalogPrices(db);
    assert.deepEqual(changed.before, first.current);
    assert.deepEqual(changed.changes.map(({ before, after }) => [before?.price, after?.price]), [['0.023', '0.033']]);

    now += 300_000;
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(initial), clock), 'unavailable');
    const afterFailure = await loadAwsS3CatalogPrices(db);
    assert.deepEqual(afterFailure.current, changed.current);
    assert.deepEqual(afterFailure.before, changed.before);
    assert.equal(afterFailure.checkedAt, changed.checkedAt);
    assert.equal(afterFailure.error, true);

    now += 300_000;
    const samePrice = { ...revised, version: '20261207000000', publicationDate: '2026-12-07T00:00:00Z' };
    now += 86_400_000;
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(samePrice), clock), 'saved');
    const afterNewVersion = await loadAwsS3CatalogPrices(db);
    assert.equal(afterNewVersion.current?.quote.version, samePrice.version);
    assert.deepEqual(afterNewVersion.before, first.current);
    assert.equal(afterNewVersion.error, false);
  } finally {
    sql.close();
  }
});

test('AWS S3 monitor is opt-in, claims only one request and rejects a response after disablement', async () => {
  const sql = new DatabaseSync(':memory:');
  try {
    const db = store(sql);
    let now = Date.parse('2026-12-06T09:00:00Z');
    const clock = () => new Date(now);
    assert.equal(await runAwsS3CatalogMonitor(db, async () => assert.fail('disabled must not fetch'), clock), false);
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(fixture()), clock), 'saved');
    const original = await loadAwsS3CatalogPrices(db);
    now += 300_000;
    assert.equal(await setAwsS3CatalogMonitor(db, true, now), true);
    let release!: () => void;
    let started!: () => void;
    const responseStarted = new Promise<void>(resolve => { started = resolve; });
    const responseGate = new Promise<void>(resolve => { release = resolve; });
    const pending = runAwsS3CatalogMonitor(db, async () => {
      started();
      await responseGate;
      return Response.json({ ...fixture(), version: '20261206000000', publicationDate: '2026-12-06T00:00:00Z' });
    }, clock);
    await responseStarted;
    try {
      assert.equal(await refreshAwsS3CatalogPrices(db, async () => assert.fail('single lease'), clock), 'limited');
      now += 300_000;
      assert.equal(await runAwsS3CatalogMonitor(db, async () => assert.fail('daily slot already reserved'), clock), false);
      assert.equal(await setAwsS3CatalogMonitor(db, false, now), true);
      assert.equal(await setAwsS3CatalogMonitor(db, true, now), true);
      assert.equal(await runAwsS3CatalogMonitor(db, async () => assert.fail('toggle retains daily reservation'), clock), false);
      assert.equal(await setAwsS3CatalogMonitor(db, false, now), true);
    } finally {
      release();
    }
    assert.equal(await pending, true);
    const stopped = await loadAwsS3CatalogPrices(db);
    assert.deepEqual(stopped.current, original.current);
    assert.equal(stopped.monitorDue, null);
  } finally {
    sql.close();
  }
});

test('AWS S3 reports revised bounds as added and removed bands and rejects conflicting same-version prices', async () => {
  const sql = new DatabaseSync(':memory:');
  try {
    const db = store(sql);
    let now = Date.parse('2026-12-06T09:00:00Z');
    const clock = () => new Date(now);
    const first = fixture();
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(first), clock), 'saved');
    now += 300_000;
    const next = fixture();
    next.terms.OnDemand[storageSku] = term(storageSku, 'GB-Mo', [
      ['0', '60000', '0.023'], ['60000', '512000', '0.022'], ['512000', 'Inf', '0.021']
    ]);
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(next), clock), 'unavailable');
    assert.equal((await loadAwsS3CatalogPrices(db)).before, null);
    now += 300_000;
    next.version = '20261206000000';
    next.publicationDate = '2026-12-06T00:00:00Z';
    assert.equal(await refreshAwsS3CatalogPrices(db, async () => Response.json(next), clock), 'saved');
    const changes = (await loadAwsS3CatalogPrices(db)).changes;
    assert.deepEqual(changes.map(({ before, after }) => [before?.begin ?? null, before?.end ?? null,
      after?.begin ?? null, after?.end ?? null]), [
      [null, null, '0', '60000'], [null, null, '60000', '512000'],
      ['0', '51200', null, null], ['51200', '512000', null, null]
    ]);
  } finally {
    sql.close();
  }
});
