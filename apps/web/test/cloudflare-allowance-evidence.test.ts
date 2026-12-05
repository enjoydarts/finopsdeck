import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadConnectionCapabilities } from '../src/lib/server/capabilities.ts';
import { countMetrics, queryMetrics } from '../src/lib/server/data.ts';
import { loadDashboardSeries, loadProviderDashboardResources } from '../src/lib/server/provider-dashboard.ts';
import { listQuotaWindows, retireQuotaWindows } from '../src/lib/server/quota-windows.ts';

const start = '2026-11-03T00:00:00.000Z';
const end = '2026-12-03T00:00:00.000Z';
const observedAt = '2026-11-15T12:00:00.000Z';
const workerLimit = 'cloudflare.workers_standard_included_cpu_ms';
const workerMeter = 'cloudflare.workers_standard_metered_cpu_ms';
const r2Meter = 'cloudflare.r2_standard_metered_class_a';
const d1Limit = 'cloudflare.d1_included_rows_read';
const d1Meter = 'cloudflare.d1_metered_rows_read';
const d1Source = 'cloudflare.workers-paid.d1.rows_read';
const kvLimit = 'cloudflare.kv_included_keys_read';
const kvMeter = 'cloudflare.kv_metered_keys_read';
const kvSource = 'cloudflare.workers-paid.kv.keys_read';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('verified','cloudflare','Verified Workers','connected','${start}',0),
    ('legacy','cloudflare','Legacy Cloudflare','paused','${start}',0),
    ('other','turso','Another provider','connected','${start}',0);`);
  const db = {
    prepare(query: string, args: SQLInputValue[] = []) {
      return {
        bind: (...values: SQLInputValue[]) => db.prepare(query, values),
        all: () => ({ results: sql.prepare(query).all(...args) }),
        first: (column?: string) => {
          const row = sql.prepare(query).get(...args);
          return column ? row?.[column] ?? null : row ?? null;
        }
      };
    },
    batch(statements: { all(): unknown }[]) { return statements.map(statement => statement.all()); }
  };
  function point(table: 'observations' | 'metric_current', connection: string, metric: string, value: string,
    { kind = 'limit', unit = 'ms', at = observedAt, periodStart = start, periodEnd = null, resetAt = periodEnd }: {
      kind?: string; unit?: string; at?: string; periodStart?: string; periodEnd?: string | null; resetAt?: string | null;
    } = {}) {
    sql.prepare(`INSERT INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
      observed_at,period_start,period_end,reset_at) VALUES (?,?,?,?,?,?,'api','actual','account','complete',?,?,?,?)`)
      .run(connection, 'account/billing-period/' + periodStart, metric, kind, value, unit, at, periodStart, periodEnd, resetAt);
  }
  function quota(connection: string, metric: string, unit: string, source: string, limit: string,
    period: { at: string; start: string; end: string | null }, origin = 'provider') {
    sql.prepare(`INSERT INTO quota_windows(connection_id,scope,scope_id,metric_key,kind,unit,window_type,
      window_cadence,origin,window_id,quota_limit,limit_kind,window_start,window_end,reset_at,observed_at,quality,coverage,source_ref)
      VALUES (?,'account','account',?, 'included',?, 'billing','month',?,?,?,'finite',?,?,?,?,?,'complete',?)`)
      .run(connection, metric, unit, origin, 'start:' + period.start, limit, period.start, period.end, period.end, period.at,
        origin === 'manual' ? 'manual' : 'actual', source);
  }
  return { db: db as unknown as D1Database, point, quota, sql, [Symbol.dispose]: () => sql.close() };
}

test('Cloudflare metric reads retain metering and verified limits while raw exports retain nominal allowances', async () => {
  using database = fixture();
  const { db, point } = database;
  const legacyLimits = [
    'cloudflare.workers_standard_included_requests', workerLimit, 'cloudflare.r2_standard_included_class_a',
    'cloudflare.r2_standard_included_class_b', 'cloudflare.r2_standard_included_storage'
  ];
  const now = Date.now();
  const active = { at: new Date(now - 1000).toISOString(), periodStart: new Date(now - 86_400_000).toISOString(),
    periodEnd: new Date(now + 29 * 86_400_000).toISOString() };
  const expired = { at: new Date(now - 30 * 86_400_000).toISOString(), periodStart: new Date(now - 40 * 86_400_000).toISOString(),
    periodEnd: new Date(now - 10 * 86_400_000).toISOString() };
  for (const table of ['metric_current', 'observations'] as const) {
    for (const id of legacyLimits) point(table, 'legacy', id, '100');
    point(table, 'legacy', r2Meter, '5', { kind: 'period_total', unit: 'requests' });
    point(table, 'verified', r2Meter, '0', { kind: 'period_total', unit: 'requests', periodEnd: '2026-11-15T00:00:00.000Z', resetAt: null });
    point(table, 'verified', workerLimit, '30000000', active);
    point(table, 'verified', workerLimit, '30000000', expired);
  }
  for (const history of [false, true]) {
    assert.equal(await countMetrics(db, { history, providerId: 'cloudflare' }), history ? 3 : 2);
    const readings = await queryMetrics(db, { history, limit: 100 });
    assert.deepEqual(readings.filter(row => row.kind === 'limit').map(row => row.periodEnd),
      history ? [active.periodEnd, expired.periodEnd] : [active.periodEnd]);
    assert.deepEqual(readings.filter(row => row.kind === 'period_total').map(row => [row.metricId, row.value]), [[r2Meter,'0']]);
    assert.deepEqual(await queryMetrics(db, { history, connectionId: 'legacy', kinds: ['limit'], limit: 100 }), []);
  }
  const raw = await queryMetrics(db, { history: true, connectionId: 'legacy', includeSupersededEvidence: true, limit: 100 });
  assert.deepEqual(raw.filter(row => row.kind === 'limit').map(row => row.metricId).sort(), legacyLimits.sort());
  assert.deepEqual(raw.filter(row => row.kind === 'period_total').map(row => [row.metricId, row.value]), [[r2Meter,'5']]);
});

test('Cloudflare chart discovery and samples skip legacy allowances on the same series', async () => {
  using database = fixture();
  const { db, point } = database;
  point('metric_current', 'legacy', workerLimit, '100');
  point('observations', 'verified', workerLimit, '100', { at: '2026-11-14T12:00:00.000Z' });
  point('observations', 'verified', 'cloudflare.r2_standard_included_class_a', '200');
  point('observations', 'verified', d1Limit, '25000000000', { unit: 'rows' });
  point('observations', 'verified', d1Limit, '25000000000', { unit: 'rows', at: '2026-11-16T12:00:00.000Z', periodEnd: end });
  point('observations', 'verified', kvLimit, '10000000', { unit: 'count', periodEnd: end });
  point('observations', 'verified', workerLimit, '30000000', { periodEnd: end });
  const resources = await loadProviderDashboardResources(db, 'cloudflare', [{ id: 'verified' }, { id: 'legacy' }]);
  assert.deepEqual(resources.map(row => row.connectionId), ['verified']);
  const interval = { fromDate: '2026-11-01', toDate: '2026-11-30',
    from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
  const result = await loadDashboardSeries(db, { resources, sections: [], interval, page: 1 });
  assert.deepEqual(result.series.map(row => [row.metricId, row.samples.map(sample => sample.value)]), [
    [d1Limit, ['25000000000']], [kvLimit, ['10000000']],
    [workerLimit, ['30000000']]
  ]);
});

test('Cloudflare D1 and KV metric readers require a bounded native allowance, and history retains expired evidence', async () => {
  using database = fixture();
  const { db, point } = database;
  const now = Date.now();
  const day = 86_400_000;
  const active = { at: new Date(now - 1000).toISOString(), periodStart: new Date(now - day).toISOString(),
    periodEnd: new Date(now + 29 * day).toISOString() };
  const expired = { at: new Date(now - 10 * day).toISOString(), periodStart: new Date(now - 35 * day).toISOString(),
    periodEnd: new Date(now - 5 * day).toISOString() };
  for (const table of ['metric_current', 'observations'] as const) {
    point(table, 'legacy', d1Limit, '25000000000', { unit: 'rows' });
    point(table, 'legacy', kvLimit, '10000000', { unit: 'requests', ...active });
    point(table, 'legacy', d1Limit, '15', { unit: 'rows', ...active });
    point(table, 'verified', d1Limit, '25000000000', { unit: 'rows', ...active });
    point(table, 'verified', kvLimit, '10000000', { unit: 'count', ...expired });
  }
  assert.equal(await countMetrics(db, { providerId: 'cloudflare' }), 1);
  assert.deepEqual((await queryMetrics(db, { providerId: 'cloudflare', history: false, limit: 10 })).map(row => row.metricId), [d1Limit]);
  assert.deepEqual((await queryMetrics(db, { providerId: 'cloudflare', history: true, limit: 10 })).map(row => row.metricId), [d1Limit, kvLimit]);
  assert.equal((await queryMetrics(db, { history: true, includeSupersededEvidence: true, connectionId: 'legacy', limit: 10 })).length, 3);
});

test('Cloudflare quota readers rank verified account windows and gate stored quota support', async () => {
  using database = fixture();
  const { db, sql } = database;
  const now = new Date().toISOString();
  const activeStart = new Date(Date.parse(now) - 86_400_000).toISOString();
  const activeEnd = new Date(Date.parse(now) + 29 * 86_400_000).toISOString();
  sql.prepare(`INSERT INTO connection_capabilities(connection_id,checked_at,report)
    SELECT id,?,'{"quotas":"supported","usage":"supported"}' FROM connections`).run(now);
  const insert = sql.prepare(`INSERT INTO quota_windows(connection_id,scope,scope_id,metric_key,kind,unit,window_type,
    window_cadence,origin,window_id,quota_limit,limit_kind,window_start,window_end,reset_at,observed_at,quality,coverage,source_ref)
    VALUES (?,'account','account',?,'included','ms','billing','month','provider',?,?,'finite',?,?,?,?,'actual','complete',?)`);
  const legacySource = 'cloudflare.billable-usage.workers-standard-cpu_ms';
  const verifiedSource = 'cloudflare.workers-paid.cpu_ms';
  insert.run('verified', workerMeter, 'start:' + activeStart, '30000000', activeStart, activeEnd, activeEnd, now, verifiedSource);
  insert.run('verified', workerMeter, 'start:' + now, '99', now, null, null, now, legacySource);
  insert.run('legacy', workerMeter, 'start:' + activeStart, '100', activeStart, null, null, now, legacySource);
  const windows = await listQuotaWindows(db, { authenticated: true, asOf: now });
  assert.deepEqual(windows.map(({ connectionId, limit, used, sourceRef }) => [connectionId, limit, used, sourceRef]), [
    ['verified', '30000000', null, verifiedSource]
  ]);
  const reports = await Promise.all(['verified', 'legacy', 'other'].map(id => loadConnectionCapabilities(db, id)));
  assert.deepEqual(reports.map(report => [report?.quotas, report?.usage]), [
    ['supported', 'supported'], ['unknown', 'supported'], ['supported', 'supported']
  ]);
  assert.equal(sql.prepare('SELECT COUNT(*) AS total FROM quota_windows').get()?.total, 3);
});

test('only a current, correctly attributed D1 or KV quota keeps Cloudflare capability support', async () => {
  using database = fixture();
  const { db, quota, sql } = database;
  const now = Date.now();
  const day = 86_400_000;
  const active = { at: new Date(now - 1000).toISOString(), start: new Date(now - day).toISOString(),
    end: new Date(now + 29 * day).toISOString() };
  const expired = { at: new Date(now - 1000).toISOString(), start: new Date(now - 30 * day).toISOString(),
    end: new Date(now - 500).toISOString() };
  sql.exec("UPDATE connections SET status = 'connected' WHERE id = 'legacy'");
  sql.prepare(`INSERT INTO connection_capabilities(connection_id,checked_at,report)
    SELECT id,?,'{"quotas":"supported"}' FROM connections WHERE provider_id='cloudflare'`).run(active.at);
  quota('verified', d1Meter, 'rows', d1Source, '25000000000', active);
  quota('legacy', d1Meter, 'rows', d1Source, '1', active);
  quota('legacy', kvMeter, 'count', kvSource, '10000000', expired);
  quota('legacy', kvMeter, 'count', d1Source, '10000000', active);
  const windows = await listQuotaWindows(db, { authenticated: true, asOf: new Date(now).toISOString() });
  assert.deepEqual(windows.map(({ metricKey, availability }) => [metricKey, availability]), [[kvMeter, 'stale'], [d1Meter, 'available']]);
  assert.equal((await loadConnectionCapabilities(db, 'verified'))?.quotas, 'supported');
  assert.equal((await loadConnectionCapabilities(db, 'legacy'))?.quotas, 'unknown');
});

test('a confirmed Cloudflare account refresh retires only selected older active Paid allowances under its lease', async () => {
  using database = fixture();
  const { db, quota, sql } = database;
  const at = '2026-11-16T12:00:00.000Z';
  const active = { at: observedAt, start, end };
  quota('verified', d1Meter, 'rows', d1Source, '25000000000', active);
  quota('verified', d1Meter, 'rows', d1Source, '25000000000', active, 'manual');
  quota('verified', d1Meter, 'rows', d1Source, '25000000000', { at, start: '2026-11-04T00:00:00.000Z', end });
  quota('verified', d1Meter, 'rows', d1Source, '25000000000', {
    at: '2026-10-15T12:00:00.000Z', start: '2026-10-03T00:00:00.000Z', end: start
  });
  quota('verified', d1Meter, 'rows', 'cloudflare.billable-usage.d1-rows_read', '25000000000', {
    ...active, start: '2026-11-05T00:00:00.000Z'
  });
  quota('verified', kvMeter, 'count', kvSource, '10000000', active);
  sql.exec("UPDATE connections SET generation = 1, lease_token = 'lease' WHERE id = 'verified'");
  const job = { connectionId: 'verified', generation: 1, leaseToken: 'lease', observedAt: at };
  const remaining = () => sql.prepare('SELECT metric_key, window_start, source_ref, origin FROM quota_windows ORDER BY metric_key, window_start, origin')
    .all().map(Object.values);
  await db.batch(retireQuotaWindows(db, { ...job, generation: 0 }, [d1Meter], { cloudflareWorkersPaid: true }));
  assert.equal(remaining().length, 6);
  await db.batch(retireQuotaWindows(db, job, [d1Meter], { cloudflareWorkersPaid: true }));
  assert.deepEqual(remaining(), [
    [d1Meter, '2026-10-03T00:00:00.000Z', d1Source, 'provider'],
    [d1Meter, start, d1Source, 'manual'],
    [d1Meter, '2026-11-04T00:00:00.000Z', d1Source, 'provider'],
    [d1Meter, '2026-11-05T00:00:00.000Z', 'cloudflare.billable-usage.d1-rows_read', 'provider'],
    [kvMeter, start, kvSource, 'provider']
  ]);
});
