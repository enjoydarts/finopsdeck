import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const organizationUuid = '497f6eca-6276-4993-bfeb-53cbbbba6f08';
const resourceId = 'product/product_analytics';
const metricId = 'posthog.native_product_usage';
const periodStart = '2026-11-01T00:00:00.000Z';
const periodEnd = '2026-12-01T00:00:00.000Z';
const reportedDate = '2026-11-28';
const token = () => randomBytes(32).toString('base64url');

function fixtureWorker(main) {
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.report.now_ms ?? ActualDate.now(); }
    };
    // Match only the PostHog batch's authority check to the fixture's fixed Worker clock.
    function posthogFixtureDB(binding,now) {
      if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid PostHog fixture clock');
      const wallClock = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
      return new Proxy(binding,{get(target,key) {
        if (key==='prepare') return sql => {
          if (sql.trimStart().startsWith('UPDATE connections SET lease_token = ?') &&
              sql.includes("provider_id = 'posthog'") &&
              sql.includes('lease_until > '+wallClock) && sql.includes('processing_until > '+wallClock)) {
            sql = sql.replaceAll(wallClock,String(now));
          }
          return target.prepare(sql);
        };
        const property = Reflect.get(target,key,target);
        return typeof property==='function' ? property.bind(target) : property;
      }});
    }
    const withReport = name => async (event, env, ctx) => {
      const query = name === 'queue'
        ? 'UPDATE fixture_posthog_report SET invocation=invocation+1 RETURNING *'
        : 'SELECT * FROM fixture_posthog_report';
      const report = await env.DB.prepare(query).first();
      const workerEnv = name==='queue' ? {...env,DB:posthogFixtureDB(env.DB,report.now_ms)} : env;
      return context.run({ db: env.DB, report }, () => worker[name](event, workerEnv, ctx));
    };
    export default { ...worker, fetch: withReport('fetch'), queue: withReport('queue') };

    const origin = 'https://eu.posthog.com';
    const billingPath = '/api/organizations/${organizationUuid}/billing/';
    const billing_period = {
      current_period_start: '${periodStart}', current_period_end: '${periodEnd}', interval: 'month'
    };
    const product = { kind: 'product', key: 'product_analytics', usage_key: 'events', addons: [] };
    function nextPage(url, page, pages) {
      if (page === pages) return null;
      url.searchParams.set('cursor', String(page + 1));
      return url.href;
    }
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== 'GET' || request.redirect !== 'manual' || url.origin !== origin ||
          !url.pathname.startsWith(billingPath) || request.headers.get('authorization') !== 'Bearer phx_fixture') {
        throw new Error('Unexpected upstream request in PostHog billing test');
      }
      const { db, report } = context.getStore();
      const route = url.pathname.slice(billingPath.length);
      await db.prepare('INSERT INTO fixture_posthog_requests VALUES (?,?,?)').bind(report.now_ms, report.invocation, route).run();
      const page = Number(url.searchParams.get('cursor') ?? 1);
      switch (route) {
        case 'invoices/':
          if (report.paginated && page < 4) {
            return Response.json({ next: nextPage(url, page, 4), previous: null, results: [{
              id: 'in_void_' + page, status: 'void', currency: null
            }] });
          }
          return Response.json({ next: null, previous: null, results: [{
            id: 'in_paid', number: 'PH-42', status: 'paid', currency: 'usd', total: '8.25', amount_due: '8.25',
            amount_paid: '8.25', period_start: '2026-10-01T00:00:00Z', period_end: '2026-11-01T00:00:00Z',
            created: '2026-11-02T00:15:00Z'
          }] });
        case 'spend/':
          return Response.json({ billing_period, usage_reported_through: '${reportedDate}',
            current_total_amount_usd: report.spend, current_total_amount_usd_after_discount: report.spend, products: [] });
        case 'limits/':
          return Response.json({ results: [{ key: 'events', limit_usd: report.spend_limit, next_period_limit_usd: null,
            spend_usd: '10.25', reached: false }] });
        case 'projects/':
          return Response.json({ count: 0, next: null, previous: null, results: [] });
        case 'spend/timeseries/':
          if (report.paginated && url.searchParams.has('breakdowns')) {
            return Response.json({ count: 8, next: nextPage(url, page, 8), results: [{
              breakdown_type: 'team', breakdown_value: String(page), dates: [], data: []
            }] });
          }
          return Response.json({ count: 0, next: null, previous: null, results: [] });
        case 'usage/':
          if (report.usage_status !== 200) return new Response(null, { status: report.usage_status });
          return Response.json({ billing_period, usage_reported_through: '${reportedDate}',
            usage_summary: report.usage === null ? [] : [{
              usage_key: 'events', usage: report.usage, limit: 1000, quota_limiting_suspended_until: null
            }],
            products: report.usage === null ? [] : [{ ...product, current_usage: report.usage + 200, usage_limit: 1000 }] });
        case 'products/':
          if (report.catalog_status !== 200) {
            return new Response(null, { status: report.catalog_status, headers: { 'Retry-After': '60' } });
          }
          return Response.json({ results: [{ ...product, name: 'Product Analytics', unit: report.unit }] });
        default:
          throw new Error('Unexpected PostHog billing route ' + route);
      }
    };
  `;
}

test('PostHog queue refreshes native usage and quota only after a complete report', { timeout: 60_000 }, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-posthog-native-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const setupToken = token();
  await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  const fixture = join(bundle, 'posthog-fixture.mjs');
  await writeFile(fixture, fixtureWorker(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({
    root, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: token() } }]
  });

  try {
    const base = (await server.listen()).url.origin;
    const { DB } = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const initialAt = '2026-11-30T09:30:00.000Z';
    await DB.batch([
      DB.prepare(`CREATE TABLE fixture_posthog_report (now_ms INTEGER, usage_status INTEGER, catalog_status INTEGER,
        usage INTEGER, spend TEXT, spend_limit INTEGER, unit TEXT, paginated INTEGER, invocation INTEGER)`),
      DB.prepare("INSERT INTO fixture_posthog_report VALUES (?,200,200,0,?,50,'event',0,0)").bind(Date.parse(initialAt), '42.7'),
      DB.prepare('CREATE TABLE fixture_posthog_requests (now_ms INTEGER, invocation INTEGER, route TEXT)')
    ]);
    const request = (path, init) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...init });
    const setup = await request('/setup', {
      method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' })
    });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    const post = (path, fields) => request(path, {
      method: 'POST', headers: { origin: base, cookie, accept: 'text/html' }, body: new URLSearchParams(fields)
    });
    const connection = await post('/connections/new/posthog?/connect', {
      label: 'Analytics billing', organizationUuid, region: 'eu', apiKey: 'phx_fixture'
    });
    assert.equal(connection.status, 200);

    async function settled(at, error) {
      const query = DB.prepare(`SELECT id,status,last_error,last_collected_at,collection_sources,retry_not_before
        FROM connections WHERE provider_id='posthog' AND status<>'pending' AND lease_token IS NULL AND last_attempt_at=?`)
        .bind(Date.parse(at));
      let row;
      for (let attempt = 0; attempt < 100; attempt++) {
        row = await query.first();
        if (row) break;
        await delay(100);
      }
      assert.ok(row, 'PostHog queue did not settle at ' + at);
      assert.deepEqual([row.status, row.last_error, row.last_collected_at], [error ? 'partial' : 'connected', error, at]);
      const sources = JSON.parse(row.collection_sources);
      assert.ok(sources.some(source => source.id === 'current_spend' && source.status === 'available'));
      return { ...row, native: sources.find(source => source.id === 'native_usage') };
    }

    const first = await settled(initialAt, null);
    const id = first.id;
    const rows = async (sql, ...args) => (await DB.prepare(sql).bind(id, ...args).all()).results;
    const nativeMetrics = () => rows(`SELECT metric_id,resource_id,value,kind,unit,currency,period_start,period_end,reported_date,observed_at
      FROM metric_current WHERE connection_id=? AND metric_id IN (?,?) ORDER BY metric_id`, metricId, metricId + '_limit');
    const nativeWindows = () => rows(`SELECT scope,scope_id,used,quota_limit,unit,currency,window_type,window_start,window_end,observed_at
      FROM quota_windows WHERE connection_id=? AND metric_key=?`, metricId);
    const expectedMetric = (metric_id, kind, value, unit, observed_at) => ({
      metric_id, resource_id: resourceId, value, kind, unit, currency: '',
      period_start: periodStart, period_end: periodEnd, reported_date: reportedDate, observed_at
    });
    const assertNative = async (used, at, unit = 'count') => {
      assert.deepEqual(await nativeMetrics(), [
        expectedMetric(metricId, 'gauge', used, unit, at), expectedMetric(metricId + '_limit', 'limit', '1000', unit, at)
      ]);
      assert.deepEqual(await nativeWindows(), [{
        scope: 'resource', scope_id: resourceId, used, quota_limit: '1000', unit, currency: '',
        window_type: 'billing', window_start: periodStart, window_end: periodEnd, observed_at: at
      }]);
    };
    const usdQuotas = () => rows(`SELECT used,quota_limit,currency FROM quota_windows
      WHERE connection_id=? AND metric_key='posthog.product_spend'`);
    const assertUsdQuota = async () => assert.deepEqual(await usdQuotas(), [{ used: '10.25', quota_limit: '50', currency: 'USD' }]);
    const assertCosts = async (at, spend) => {
      assert.deepEqual(await rows(`SELECT metric_id,billing_currency,billed_cost,reported_cost,focus_input_version
        FROM cost_records WHERE connection_id=? AND observed_at=? AND metric_id LIKE 'posthog.%' ORDER BY metric_id`, at), [
        { metric_id: 'posthog.current_period_spend', billing_currency: 'USD', billed_cost: null,
          reported_cost: spend, focus_input_version: null },
        { metric_id: 'posthog.invoice_total', billing_currency: 'USD', billed_cost: '8.25',
          reported_cost: null, focus_input_version: null }
      ]);
    };
    const resync = async (at, {
      usageStatus = 200, catalogStatus = 200, usage = null, spend, spendLimit = 50, unit = 'event', error = null, paginated = false
    }) => {
      await DB.prepare(`UPDATE fixture_posthog_report
        SET now_ms=?,usage_status=?,catalog_status=?,usage=?,spend=?,spend_limit=?,unit=?,paginated=?,invocation=0`)
        .bind(Date.parse(at), usageStatus, catalogStatus, usage, spend, spendLimit, unit, Number(paginated)).run();
      const response = await post('/connections?/collect', { connectionId: id });
      assert.equal(response.status, 200);
      const result = await settled(at, error);
      const { results: requests } = await DB.prepare(`SELECT route FROM fixture_posthog_requests
        WHERE now_ms=? AND route IN ('usage/','products/') ORDER BY rowid`).bind(Date.parse(at)).all();
      assert.deepEqual(requests.map(({ route }) => route), usageStatus === 200 ? ['usage/', 'products/'] : ['usage/']);
      return result;
    };

    await assertNative('0', initialAt);
    assert.deepEqual(first.native, { id: 'native_usage', status: 'available' });
    await assertCosts(initialAt, '42.7');
    const browser = async path => {
      const response = await request(path, { headers: { cookie, accept: 'text/html' } });
      assert.equal(response.status, 200, path);
      return response.text();
    };
    const dashboard = await browser('/dashboards/posthog?' + new URLSearchParams({ connection: id, resource: resourceId }));
    const chart = dashboard.match(/<article\b[^>]*data-metric-id="posthog\.native_product_usage"[^>]*>[\s\S]*?<\/article>/)?.[0];
    assert.ok(chart, 'the scoped dashboard renders the native usage chart');
    assert.match(chart, /<h3\b[^>]*>Product and add-on usage<\/h3>/);
    const usage = await browser('/connections/' + id + '?view=usage');
    const quota = usage.match(/<tr\b[^>]*>\s*<th\b[^>]*>\s*<span\b[^>]*>Product and add-on usage<\/span>[\s\S]*?<\/tr>/)?.[0];
    assert.ok(quota, 'the connection usage page renders the native product quota');
    assert.match(quota, /<td\b[^>]*title="0 count"/);
    assert.match(quota, /<td\b[^>]*title="1000 count"/);
    const overview = await browser('/connections/' + id);
    assert.match(overview, /<dt\b[^>]*>Usage analytics<\/dt>\s*<dd\b[^>]*>Collected\b/);

    const deniedAt = '2026-11-30T09:40:00.000Z';
    const denied = await resync(deniedAt, { usageStatus: 403, spend: '43.7', error: 'unauthorized' });
    assert.deepEqual(denied.native, { id: 'native_usage', status: 'unavailable', error: 'unauthorized' });
    await assertNative('0', initialAt);
    await assertCosts(deniedAt, '43.7');

    const throttledAt = '2026-11-30T09:50:00.000Z';
    const throttled = await resync(throttledAt, { catalogStatus: 429, usage: 25, spend: '44.7', error: 'rate_limited' });
    assert.deepEqual(throttled.native, { id: 'native_usage', status: 'unavailable', error: 'rate_limited' });
    assert.equal(throttled.retry_not_before, Date.parse(throttledAt) + 60_000);
    await assertNative('0', initialAt);
    await assertCosts(throttledAt, '44.7');

    const replacedAt = '2026-11-30T10:00:00.000Z';
    const replaced = await resync(replacedAt, { usage: 25, spend: '45.7', paginated: true });
    const { results: invocations } = await DB.prepare(`SELECT invocation, count(*) AS requests,
        sum(route IN ('usage/','products/')) AS native_requests
      FROM fixture_posthog_requests WHERE now_ms=? GROUP BY invocation ORDER BY invocation`).bind(Date.parse(replacedAt)).all();
    assert.deepEqual(invocations, [
      { invocation: 1, requests: 16, native_requests: 0 }, { invocation: 2, requests: 2, native_requests: 2 }
    ]);
    assert.deepEqual(replaced.native, { id: 'native_usage', status: 'available' });
    await assertNative('25', replacedAt);
    await assertCosts(replacedAt, '45.7');

    const changedUnitAt = '2026-11-30T10:10:00.000Z';
    const changedUnit = await resync(changedUnitAt, { usage: 30, spend: '45.8', unit: 'request' });
    assert.deepEqual(changedUnit.native, { id: 'native_usage', status: 'available' });
    await assertNative('30', changedUnitAt, 'requests');
    await assertUsdQuota();

    const emptiedAt = '2026-11-30T10:20:00.000Z';
    const emptied = await resync(emptiedAt, { spend: '46.7' });
    assert.deepEqual(emptied.native, { id: 'native_usage', status: 'no_data' });
    assert.deepEqual(await nativeMetrics(), []);
    assert.deepEqual(await nativeWindows(), []);
    await assertCosts(emptiedAt, '46.7');
    await assertUsdQuota();

    const uncappedAt = '2026-11-30T10:30:00.000Z';
    await resync(uncappedAt, { spend: '47.7', spendLimit: null });
    assert.deepEqual(await usdQuotas(), []);
    await assertCosts(uncappedAt, '47.7');
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
