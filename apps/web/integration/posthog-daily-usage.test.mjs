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
const meter = 'event_count_in_period';
const metricId = 'posthog.daily_usage_' + meter;
const nativeMetricId = 'posthog.native_product_usage';
const productId = 'product/product_analytics';
const day = '2026-11-15';
const invalidProjectDay = '2026-11-16';
const deniedDay = '2026-11-17';
const unpublishedDay = '2026-11-29';
const initialAt = '2026-11-30T09:30:00.000Z';
const token = () => randomBytes(32).toString('base64url');
const midnight = date => date + 'T00:00:00.000Z';

function fixtureWorker(main) {
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.clock.now_ms ?? ActualDate.now(); }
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
    const withFixture = name => async (event, env, ctx) => {
      const clock = await env.DB.prepare('SELECT * FROM fixture_posthog_clock').first();
      const workerEnv = name==='queue' ? {...env,DB:posthogFixtureDB(env.DB,clock.now_ms)} : env;
      return context.run({ db: env.DB, clock }, () => worker[name](event, workerEnv, ctx));
    };
    export default { ...worker, fetch: withFixture('fetch'), queue: withFixture('queue') };

    const origin = 'https://eu.posthog.com';
    const billingPath = '/api/organizations/${organizationUuid}/billing/';
    const billing_period = {
      current_period_start: '2026-11-01T00:00:00Z',
      current_period_end: '2026-12-01T00:00:00Z', interval: 'month'
    };
    const usage_reported_through = '2026-11-28';
    const product = { kind: 'product', key: 'product_analytics', usage_key: 'events', addons: [] };
    const meter = '${meter}';
    const envelope = (results = [], count = results.length, next = null, previous = null) =>
      Response.json({ count, next, previous, results });
    const series = (id, label, date, value, breakdown_type, breakdown_value) =>
      ({ id, label, dates: [date], data: [value], breakdown_type, breakdown_value });
    const projectSeries = (id, date, value) => series(Number(id), 'Project ' + id, date, value, 'multiple', [meter, id]);

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== 'GET' || request.redirect !== 'manual' || url.origin !== origin ||
          !url.pathname.startsWith(billingPath) || request.headers.get('authorization') !== 'Bearer phx_fixture') {
        throw new Error('Unexpected upstream request in PostHog usage history test');
      }
      const { db, clock } = context.getStore();
      const route = url.pathname.slice(billingPath.length);
      const date = url.searchParams.get('start_date');
      const breakdowns = url.searchParams.get('breakdowns');
      const cursor = url.searchParams.get('cursor');
      await db.prepare('INSERT INTO fixture_posthog_requests VALUES (?, ?, ?, ?, ?)')
        .bind(clock.now_ms, route, date, breakdowns, cursor).run();
      switch (route) {
        case 'spend/':
          if (clock.spend_status !== 200) return new Response(null, { status: clock.spend_status });
          return Response.json({ billing_period, usage_reported_through,
            current_total_amount_usd: '42.70', current_total_amount_usd_after_discount: '41.70', products: [] });
        case 'limits/':
        case 'invoices/':
        case 'projects/':
          return envelope();
        case 'usage/':
          if (clock.empty_snapshot) return Response.json({ billing_period, usage_reported_through, usage_summary: [], products: [] });
          return Response.json({ billing_period, usage_reported_through,
            usage_summary: [{ usage_key: 'events', usage: 414, limit: 1000, quota_limiting_suspended_until: null }],
            products: [{ ...product, current_usage: 449, usage_limit: 1000 }] });
        case 'products/':
          return envelope([{ ...product, name: 'Product Analytics', unit: 'event' }]);
        case 'spend/timeseries/':
          return date === '${day}' && breakdowns === null
            ? envelope([series(0, 'Organization', date, 7.25, null, null)])
            : envelope();
        case 'usage/timeseries/': {
          if (url.searchParams.get('end_date') !== date || url.searchParams.get('interval') !== 'day') {
            throw new Error('Expected a single UTC day in the PostHog usage timeseries query');
          }
          if (breakdowns === '["type"]' && cursor === null) {
            return envelope([series(0, 'Product analytics events', date, date === '${invalidProjectDay}' ? 0 : 21, 'type', meter)]);
          }
          if (breakdowns !== '["type","team"]' || !/^\\d+$/.test(url.searchParams.get('limit') ?? '')) {
            throw new Error('Unexpected PostHog usage timeseries breakdown or page limit');
          }
          if (cursor === null) {
            url.searchParams.set('cursor', 'project-page-2');
            return envelope([projectSeries('12', date, 19)], 2, url.href);
          }
          if (cursor !== 'project-page-2') throw new Error('Unexpected PostHog project page cursor');
          url.searchParams.delete('cursor');
          return envelope([projectSeries('34', date === '${invalidProjectDay}' ? '${day}' : date, 2)], 2, null, url.href);
        }
        default:
          throw new Error('Unexpected PostHog billing route ' + route);
      }
    };
  `;
}

test('PostHog manual history archives closed-day usage for each verified billing scope', { timeout: 60_000 }, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-posthog-history-'));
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
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_posthog_clock (now_ms INTEGER NOT NULL, spend_status INTEGER NOT NULL, empty_snapshot INTEGER NOT NULL)'),
      DB.prepare('INSERT INTO fixture_posthog_clock VALUES (?, 200, 0)').bind(Date.parse(initialAt)),
      DB.prepare('CREATE TABLE fixture_posthog_requests (now_ms INTEGER, route TEXT, date TEXT, breakdowns TEXT, cursor TEXT)')
    ]);
    const request = (path, init) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...init });
    const setup = await request('/setup', {
      method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'ja', timeZone: 'UTC', displayCurrency: 'USD' })
    });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const post = (path, fields) => request(path, {
      method: 'POST', headers: { origin: base, cookie, accept: 'text/html' }, body: new URLSearchParams(fields)
    });
    const rows = async (sql, ...args) => (await DB.prepare(sql).bind(...args).all()).results;

    async function settled(statement) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const row = await statement.first();
        if (row) return row;
        await delay(100);
      }
      assert.fail('PostHog queue did not settle');
    }

    const connection = await post('/connections/new/posthog?/connect', {
      label: 'Analytics billing', organizationUuid, region: 'eu', apiKey: 'phx_fixture'
    });
    assert.equal(connection.status, 200);
    const { id } = await settled(DB.prepare(`SELECT id FROM connections WHERE provider_id='posthog'
      AND status='connected' AND lease_token IS NULL AND last_collected_at=?`).bind(initialAt));
    const upstream = at => rows(`SELECT route,date,breakdowns,cursor FROM fixture_posthog_requests
      WHERE now_ms=? ORDER BY rowid`, Date.parse(at));
    const current = () => rows(`SELECT resource_id,metric_id,value,observed_at FROM metric_current
      WHERE connection_id=? AND metric_id IN (?, ?, ?) ORDER BY metric_id,resource_id`, id, metricId, nativeMetricId, nativeMetricId + '_limit');
    const quotas = () => rows(`SELECT scope_id,used,quota_limit,unit,observed_at FROM quota_windows
      WHERE connection_id=? AND metric_key=?`, id, nativeMetricId);
    const archived = () => rows(`SELECT resource_id,value,kind,unit,currency,source,quality,coverage,completeness,
        period_start,period_end,reported_date,observed_at FROM observations
      WHERE connection_id=? AND metric_id=? ORDER BY period_start,resource_id`, id, metricId);
    const expected = (resource_id, value, reported_date, end, observed_at) => ({
      resource_id, value, kind: 'period_total', unit: 'count', currency: '', source: 'api', quality: 'actual',
      coverage: 'resource', completeness: 'complete', period_start: midnight(reported_date),
      period_end: midnight(end), reported_date, observed_at
    });
    async function backfill(date, at, spendStatus = 200) {
      await DB.prepare('UPDATE fixture_posthog_clock SET now_ms=?,spend_status=?').bind(Date.parse(at), spendStatus).run();
      const response = await post('/connections/' + id + '?/history', { from: date, to: date });
      assert.equal(response.status, 200, await response.text());
      return settled(DB.prepare(`SELECT h.status,h.last_error FROM connection_backfills h JOIN connections c ON c.id=h.connection_id
        WHERE h.connection_id=? AND h.status<>'pending' AND c.lease_token IS NULL`).bind(id));
    }

    assert.deepEqual(await archived(), []);
    assert.equal((await upstream(initialAt)).some(row => row.route === 'usage/timeseries/'), false);
    const nativeCurrent = await current();
    const nativeQuotas = await quotas();
    assert.deepEqual(nativeCurrent.map(row => [row.resource_id,row.metric_id,row.value]), [
      [productId, nativeMetricId, '414'], [productId, nativeMetricId + '_limit', '1000']
    ]);
    assert.deepEqual(nativeQuotas, [{ scope_id: productId, used: '414', quota_limit: '1000', unit: 'count', observed_at: initialAt }]);

    const collectedAt = '2026-11-30T09:40:00.000Z';
    assert.deepEqual(await backfill(day, collectedAt), { status: 'completed', last_error: null });
    const firstDay = [
      expected(productId, '21', day, invalidProjectDay, collectedAt),
      expected('project/12', '19', day, invalidProjectDay, collectedAt),
      expected('project/34', '2', day, invalidProjectDay, collectedAt)
    ];
    assert.deepEqual(await archived(), firstDay);
    const trace = await upstream(collectedAt);
    const spendRead = trace.findIndex(row => row.route === 'spend/');
    assert.ok(spendRead >= 0 && spendRead < trace.findIndex(row => row.route === 'usage/timeseries/'));
    assert.deepEqual(trace.filter(row => row.route === 'usage/timeseries/')
      .sort((a, b) => a.breakdowns.length - b.breakdowns.length || Number(a.cursor !== null) - Number(b.cursor !== null)), [
      { route: 'usage/timeseries/', date: day, breakdowns: '["type"]', cursor: null },
      { route: 'usage/timeseries/', date: day, breakdowns: '["type","team"]', cursor: null },
      { route: 'usage/timeseries/', date: day, breakdowns: '["type","team"]', cursor: 'project-page-2' }
    ]);
    assert.equal(trace.some(row => row.route === 'usage/' || row.route === 'products/'), false);
    assert.deepEqual(await rows(`SELECT metric_id,billing_currency,billed_cost,reported_cost,focus_input_version FROM cost_records
      WHERE connection_id=? AND (charge_period_start=? OR metric_id=?)`, id, midnight(day), metricId), [{
      metric_id: 'posthog.daily_spend', billing_currency: 'USD', billed_cost: null, reported_cost: '7.25', focus_input_version: null
    }]);

    const invalidAt = '2026-11-30T09:50:00.000Z';
    assert.deepEqual(await backfill(invalidProjectDay, invalidAt), { status: 'completed', last_error: 'invalid_response' });
    const allDays = [...firstDay, expected(productId, '0', invalidProjectDay, deniedDay, invalidAt)];
    assert.deepEqual(await archived(), allDays);

    const replayAt = '2026-11-30T10:00:00.000Z';
    assert.deepEqual(await backfill(day, replayAt), { status: 'completed', last_error: null });
    assert.deepEqual(await archived(), allDays);

    const unpublishedAt = '2026-11-30T10:10:00.000Z';
    assert.deepEqual(await backfill(unpublishedDay, unpublishedAt), { status: 'completed', last_error: null });
    assert.equal((await upstream(unpublishedAt)).some(row => row.route === 'usage/timeseries/'), false);
    assert.deepEqual(await archived(), allDays);

    const deniedAt = '2026-11-30T10:20:00.000Z';
    assert.equal((await backfill(deniedDay, deniedAt, 403)).last_error, 'unauthorized');
    assert.equal((await upstream(deniedAt)).some(row => row.route === 'usage/timeseries/'), false);
    assert.deepEqual(await archived(), allDays);
    assert.deepEqual(await current(), nativeCurrent);
    assert.deepEqual(await quotas(), nativeQuotas);

    const exported = await request('/api/v1/exports?' + new URLSearchParams({ connectionId: id }), {
      headers: { cookie, accept: 'application/json' }
    });
    assert.equal(exported.status, 200);
    const exportedUsage = (await exported.json()).data.filter(row => row.metricId === metricId)
      .map(row => [row.resourceId, row.value, row.unit, row.periodStart, row.periodEnd]).sort();
    assert.deepEqual(exportedUsage, allDays
      .map(row => [row.resource_id, row.value, row.unit, row.period_start, row.period_end]).sort());

    for (const [resource, value] of [[productId, '0'], ['project/12', '19']]) {
      const filters = new URLSearchParams({ connection: id, resource, from: day, to: invalidProjectDay });
      const response = await request('/dashboards/posthog?' + filters, {
        headers: { cookie, accept: 'text/html' }
      });
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, /<html\b[^>]*lang="ja"/);
      const chart = html.match(/<article\b[^>]*data-metric-id="posthog\.daily_usage_event_count_in_period"[^>]*>[\s\S]*?<\/article>/)?.[0];
      assert.ok(chart, 'PostHog daily usage chart missing from ' + resource);
      assert.ok(chart.includes('data-series-resource="' + resource + '"'));
      assert.match(chart, /<h3\b[^>]*>分析イベント数（日次）<\/h3>/);
      assert.match(chart, new RegExp('<strong\\b[^>]*title="' + value + ' 件"[^>]*>' + value + ' 件</strong>'));
    }

    const emptySnapshotAt = '2026-11-30T10:30:00.000Z';
    await DB.prepare('UPDATE fixture_posthog_clock SET now_ms=?,spend_status=200,empty_snapshot=1')
      .bind(Date.parse(emptySnapshotAt)).run();
    assert.equal((await post('/connections?/collect',{connectionId:id})).status,200);
    await settled(DB.prepare(`SELECT 1 FROM connections WHERE id=? AND status='connected'
      AND lease_token IS NULL AND last_collected_at=?`).bind(id,emptySnapshotAt));
    assert.deepEqual(await current(),[]);
    assert.deepEqual(await quotas(),[]);
    assert.deepEqual(await archived(),allDays);
    const usage = await request('/connections/' + id + '?view=usage',{headers:{cookie,accept:'text/html'}});
    assert.equal(usage.status,200);
    assert.match(await usage.text(),/<a\b[^>]*href="\?view=usage"[^>]*aria-current="page"[^>]*>/);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
