import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { encryptCredentials } from '../../../packages/core/src/security.ts';
import { formatAlertValue } from '../src/lib/alert-values.ts';

const built = new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url);
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const connectionId = 'cf300000-0000-4000-8000-000000000001';
const connectionLabel = 'Cloudflare operation allowance fixture';
const accountId = 'a'.repeat(32);
const apiKey = 'synthetic-cloudflare-api-key';
const subscriptionId = 'WORKERSFIXTURE1234';
const cycleStart = '2026-11-06T00:00:00.000Z';
const resetAt = '2026-12-06T00:00:00.000Z';
const usageThrough = '2026-12-05T00:00:00.000Z';
const projectedLimitAt = '2026-12-05T18:00:00.000Z';
const now = '2026-12-05T12:00:00.000Z';
const d1Price = 'https://developers.cloudflare.com/d1/platform/pricing/';
const kvPrice = 'https://developers.cloudflare.com/kv/platform/pricing/';
const meters = [
  { id: 'd1_metered_rows_read', label: 'D1 rows read (billing cycle)', service: 'D1 - Rows Read', upstreamUnit: 'rows',
    unit: 'rows', limit: 25_000_000_000, overage: '0.000000001', price: d1Price },
  { id: 'd1_metered_rows_written', label: 'D1 rows written (billing cycle)', service: 'd1_rows_written', upstreamUnit: 'rows',
    unit: 'rows', limit: 50_000_000, overage: '0.000001', price: d1Price },
  { id: 'kv_metered_keys_read', label: 'KV keys read (billing cycle)', service: 'worker_kv_reads', upstreamUnit: 'keys',
    unit: 'count', limit: 10_000_000, overage: '0.0000005', price: kvPrice },
  { id: 'kv_metered_keys_written', label: 'KV keys written (billing cycle)', service: 'KV Writes', upstreamUnit: 'keys',
    unit: 'count', limit: 1_000_000, overage: '0.000005', price: kvPrice },
  { id: 'kv_metered_keys_deleted', label: 'KV keys deleted (billing cycle)', service: 'worker_kv_deletes', upstreamUnit: 'keys',
    unit: 'count', limit: 1_000_000, overage: '0.000005', price: kvPrice },
  { id: 'kv_metered_list_requests', label: 'KV list requests (billing cycle)', service: 'KV Lists', upstreamUnit: 'requests',
    unit: 'requests', limit: 1_000_000, overage: '0.000005', price: kvPrice }
];
const writtenMetric = 'cloudflare.d1_metered_rows_written';
const keyReadMetric = 'cloudflare.kv_metered_keys_read';
const listMetric = 'cloudflare.kv_metered_list_requests';
const fxPath = '/stats/eurofxref/eurofxref-hist-90d.xml';
const token = () => randomBytes(32).toString('base64url');
const accountRoute = '/client/v4/accounts/' + accountId;

function billingRows(mixed) {
  const day = value => '2026-12-0' + value + 'T00:00:00.000Z';
  const reading = (ServiceName, ConsumedUnit, ConsumedQuantity, ChargePeriodStart, ChargePeriodEnd, BillingCurrency = 'USD') => ({
    BillingAccountId: accountId, ChargeCategory: 'Usage', BillingCurrency, BillingPeriodStart: cycleStart,
    ChargePeriodStart, ChargePeriodEnd, ServiceName, ConsumedUnit, ConsumedQuantity,
    SubscriptionId: subscriptionId, BilledCost: 0, ContractedCost: 0
  });
  return [
    ...meters.flatMap(({ id, service, upstreamUnit, limit }) => {
      // Three four-operation days leave three operations until the allowance and one future operation in overage.
      const zero = mixed && id === 'kv_metered_list_requests';
      return [
        reading(service, upstreamUnit, zero ? 0 : limit - 15, cycleStart, day(2),
          mixed && id === 'kv_metered_keys_read' ? 'EUR' : 'USD'),
        ...[2, 3, 4].map(value => reading(service,
          mixed && id === 'd1_metered_rows_written' && value === 4 ? 'unrecognized rows' : upstreamUnit,
          zero ? 0 : 4, day(value), day(value + 1)))
      ];
    }),
    reading('D1 - Storage', 'GB-months', 1, cycleStart, usageThrough),
    reading('KV Storage', 'GB-months', 1, cycleStart, usageThrough)
  ];
}

function fixtureWorker(entrypoint) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const fixture = new AsyncLocalStorage();
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return fixture.getStore()?.at_ms ?? RealDate.now(); }
    };
    const clocked = handler => async (event, env, ctx) => {
      const state = await env.DB.prepare('SELECT at_ms, mixed FROM fixture_state').first();
      return fixture.run({ ...state, db: env.DB }, () => worker[handler](event, env, ctx));
    };
    export default { ...worker, fetch: clocked('fetch'), queue: clocked('queue') };
    const accountRoute = ${JSON.stringify(accountRoute)};
    const subscriptionId = ${JSON.stringify(subscriptionId)};
    const accountId = ${JSON.stringify(accountId)};
    const billable = ${JSON.stringify([billingRows(false), billingRows(true)])};
    const subscription = {
      id: subscriptionId, state: 'Paid', frequency: 'monthly',
      rate_plan: { id: 'WORKERS_PAID', is_contract: false, externally_managed: false, scope: 'account' },
      current_period_start: ${JSON.stringify(cycleStart)}, current_period_end: ${JSON.stringify(resetAt)}
    };
    const envelope = result => Response.json({ success: true, errors: [], result });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const { db, mixed } = fixture.getStore();
      const operation = request.method === 'POST' ? (await request.json()).operationName : '';
      await db.prepare('INSERT INTO fixture_reads VALUES (?)')
        .bind([request.method, url.pathname + url.search, operation].filter(Boolean).join(' ')).run();
      if (request.method === 'GET' && url.href === ${JSON.stringify('https://www.ecb.europa.eu' + fxPath)} &&
          !request.headers.has('authorization')) {
        return new Response(null, { status: 503 });
      }
      if (url.origin !== 'https://api.cloudflare.com' ||
          request.headers.get('authorization') !== ${JSON.stringify('Bearer ' + apiKey)}) {
        throw new Error('Unexpected Cloudflare account or credential');
      }
      if (request.method === 'GET' && url.pathname === accountRoute + '/d1/database') {
        return Response.json({ success: true, errors: [], result: [],
          result_info: { page: 1, per_page: 100, total_count: 0 } });
      }
      if (request.method === 'POST' && url.pathname === '/client/v4/graphql') {
        return Response.json({ data: { viewer: { accounts: [{ accountTag: accountId }] } } });
      }
      if (request.method === 'GET' && url.pathname === accountRoute + '/r2/metrics' && !url.search) {
        return new Response(null, { status: 403 });
      }
      if (request.method === 'GET' && url.pathname === accountRoute + '/billable-usage' && !url.search) {
        return envelope(billable[mixed]);
      }
      if (request.method === 'GET' && url.pathname === accountRoute + '/subscriptions/' + subscriptionId && !url.search) {
        return envelope(subscription);
      }
      throw new Error('Unexpected Cloudflare route: ' + url.pathname);
    };
  `;
}

function forecastSection(html, title) {
  const section = html.match(new RegExp('<section\\b[^>]*aria-labelledby="' + title + '"[^>]*>[\\s\\S]*?</section>'))?.[0];
  assert.ok(section, title);
  return section;
}

function assertRenderedForecasts(usageHtml, overviewHtml) {
  const usage = forecastSection(usageHtml, 'allowance-forecast-title');
  const overview = forecastSection(overviewHtml, 'dashboard-allowance-title');
  for (const [section, element] of [[usage, 'tr'], [overview, 'li']]) {
    const items = section.match(new RegExp('<' + element + '\\b[^>]*>[\\s\\S]*?</' + element + '>', 'g')) ?? [];
    for (const meter of meters) {
      const row = items.find(item => item.includes(meter.label));
      assert.ok(row, meter.label);
      assert.ok(row.includes(connectionLabel));
      assert.ok(row.includes('datetime="' + projectedLimitAt + '"'));
      assert.ok(row.includes('datetime="' + resetAt + '"'));
      assert.ok(row.includes('href="' + meter.price + '"'));
      assert.ok(row.includes(formatAlertValue('en', meter.overage, 'USD', 'money')), meter.label + ' price');
    }
  }
}

test('Cloudflare collection publishes eligible D1 and KV operation forecasts through Usage, Overview, REST and MCP', { timeout: 70_000 }, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const builtDirectory = dirname(fileURLToPath(built));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-cloudflare-operation-forecast-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  await cp(builtDirectory, bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  const entrypoint = join(bundle, 'upstream-fixture.mjs');
  await writeFile(entrypoint, fixtureWorker(config.main));
  config.main = entrypoint;
  config.assets.directory = resolve(builtDirectory, config.assets.directory);
  await writeFile(configPath, JSON.stringify(config));
  const setupToken = token();
  const encryptionKey = token();
  const server = createTestHarness({ root, workers: [{ configPath, secrets: {
    SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey
  } }] });
  try {
    const base = (await server.listen()).url.origin;
    const { DB } = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_state (at_ms INTEGER NOT NULL, mixed INTEGER NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_reads (request TEXT NOT NULL)'),
      DB.prepare('INSERT INTO fixture_state VALUES (?, 1)').bind(Date.parse(now)),
      DB.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
        VALUES (?, 'cloudflare', ?, 'connected', ?, ?)`).bind(connectionId, connectionLabel, now, Date.parse(resetAt)),
      DB.prepare('INSERT INTO credentials (connection_id, encrypted) VALUES (?, ?)')
        .bind(connectionId, await encryptCredentials(encryptionKey, connectionId, { accountId, apiKey }))
    ]);
    const request = (path, options) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...options });
    const setup = await request('/setup', { method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' }) });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const action = async (path, fields) => {
      const response = await request(path, { method: 'POST',
        headers: { origin: base, cookie, accept: 'application/json', 'x-sveltekit-action': 'true' },
        body: new URLSearchParams(fields) });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.type, 'success', JSON.stringify(result));
      return JSON.parse(result.data);
    };
    const issued = await action('/settings?/createToken', { label: 'Cloudflare operations integration', days: '1' });
    const bearer = { authorization: 'Bearer ' + issued[issued[0].token] };
    const collect = async at => {
      await action('/connections?/collect', { connectionId });
      for (let attempt = 0; attempt < 100; attempt++) {
        const row = await DB.prepare('SELECT lease_token, last_collected_at FROM connections WHERE id = ?').bind(connectionId).first();
        if (row.lease_token === null && row.last_collected_at === at) return;
        await delay(100);
      }
      assert.fail('Cloudflare snapshot did not finish at ' + at);
    };
    const rest = async () => {
      const response = await request('/api/v1/allowance-forecasts?connectionId=' + connectionId, { headers: bearer });
      assert.equal(response.status, 200);
      return (await response.json()).data;
    };
    const mcp = async () => {
      const response = await request('/mcp', { method: 'POST',
        headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'get_allowance_forecasts', arguments: { connectionId } } }) });
      assert.equal(response.status, 200);
      return (await response.json()).result.structuredContent.data;
    };
    const browser = async path => {
      const response = await request(path, { headers: { cookie, accept: 'text/html' } });
      assert.equal(response.status, 200, path);
      return response.text();
    };

    await collect(now);
    const mixedReport = await rest();
    const mixedRows = new Map(mixedReport.rows.map(row => [row.metricId, row]));
    assert.equal(mixedRows.get(keyReadMetric)?.projectedLimitAt, projectedLimitAt);
    assert.equal(mixedRows.get(keyReadMetric)?.projectedOverageCost, null);
    assert.equal(mixedRows.get(writtenMetric)?.projectedLimitAt ?? null, null);
    assert.equal(mixedRows.get(writtenMetric)?.projectedOverageCost ?? null, null);
    assert.deepEqual([mixedRows.get(listMetric)?.reason, mixedRows.get(listMetric)?.used, mixedRows.get(listMetric)?.dailyUsage],
      ['no_usage', '0', '0']);
    assert.equal(mixedRows.get(listMetric)?.projectedOverageCost?.amount, '0');
    assert.deepEqual(await mcp(), mixedReport);

    const confirmedAt = '2026-12-05T12:06:00.000Z';
    await DB.prepare('UPDATE fixture_state SET at_ms = ?, mixed = 0').bind(Date.parse(confirmedAt)).run();
    await collect(confirmedAt);
    const report = await rest();
    assert.equal(report.truncated, false);
    assert.deepEqual(report.rows.map(row => row.metricId).sort(), meters.map(meter => 'cloudflare.' + meter.id).sort());
    for (const row of report.rows) {
      const meter = meters.find(meter => row.metricId === 'cloudflare.' + meter.id);
      assert.deepEqual([row.connectionId, row.unit, row.used, row.limit, row.dailyUsage, row.observedDays,
        row.windowStart, row.usageThrough, row.resetAt, row.projectedLimitAt, row.reason],
      [connectionId, meter.unit, String(meter.limit - 3), String(meter.limit), '4', 3,
        cycleStart, usageThrough, resetAt, projectedLimitAt, 'projected']);
      assert.deepEqual(row.projectedOverageCost,
        { amount: meter.overage, currency: 'USD', unitPrice: meter.overage, priceSource: meter.price });
    }
    assert.deepEqual(await mcp(), report);
    assertRenderedForecasts(await browser('/usage'), await browser('/'));

    await DB.prepare('UPDATE fixture_state SET at_ms = ?').bind(Date.parse(resetAt)).run();
    const expired = await rest();
    assert.deepEqual(expired, { rows: [], truncated: false });
    assert.deepEqual(await mcp(), expired);

    const { results } = await DB.prepare('SELECT request FROM fixture_reads ORDER BY rowid').all();
    // Overview can request display-currency rates for the unrelated EUR billed cost.
    const fxRequest = 'GET ' + fxPath;
    const requests = results.map(row => row.request).filter(request => request !== fxRequest);
    assert.deepEqual(results.map(row => row.request).filter(request => request === fxRequest), [fxRequest]);
    const paths = [
      'GET ' + accountRoute + '/billable-usage',
      'GET ' + accountRoute + '/d1/database?' + new URLSearchParams({ fields: 'uuid,name,file_size', per_page: '100', page: '1' }),
      'GET ' + accountRoute + '/r2/metrics',
      'GET ' + accountRoute + '/subscriptions/' + subscriptionId,
      'POST /client/v4/graphql AccountUsage',
      'POST /client/v4/graphql R2Bandwidth'
    ].sort();
    assert.deepEqual(requests.slice(0, 6).sort(), paths);
    assert.deepEqual(requests.slice(6).sort(), paths);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
