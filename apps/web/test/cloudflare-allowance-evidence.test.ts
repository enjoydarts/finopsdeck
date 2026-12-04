import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadConnectionCapabilities } from '../src/lib/server/capabilities.ts';
import { countMetrics, queryMetrics } from '../src/lib/server/data.ts';
import { loadDashboardSeries, loadProviderDashboardResources } from '../src/lib/server/provider-dashboard.ts';
import { listQuotaWindows } from '../src/lib/server/quota-windows.ts';

const start = '2026-11-03T00:00:00.000Z';
const end = '2026-12-03T00:00:00.000Z';
const observedAt = '2026-11-15T12:00:00.000Z';
const workerLimit = 'cloudflare.workers_standard_included_cpu_ms';
const workerMeter = 'cloudflare.workers_standard_metered_cpu_ms';
const r2Meter = 'cloudflare.r2_standard_metered_class_a';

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
    { kind = 'limit', unit = 'ms', at = observedAt, periodStart = start, periodEnd = null }: {
      kind?: string; unit?: string; at?: string; periodStart?: string; periodEnd?: string | null;
    } = {}) {
    sql.prepare(`INSERT INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
      observed_at,period_start,period_end,reset_at) VALUES (?,?,?,?,?,?,'api','actual','account','complete',?,?,?,?)`)
      .run(connection, 'account/billing-period/' + periodStart, metric, kind, value, unit, at, periodStart, periodEnd, periodEnd);
  }
  return { db: db as unknown as D1Database, point, sql, [Symbol.dispose]: () => sql.close() };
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
    point(table, 'verified', workerLimit, '30000000', active);
    point(table, 'verified', workerLimit, '30000000', expired);
  }
  for (const history of [false, true]) {
    assert.equal(await countMetrics(db, { history, providerId: 'cloudflare' }), history ? 3 : 2);
    const readings = await queryMetrics(db, { history, limit: 100 });
    assert.deepEqual(readings.filter(row => row.kind === 'limit').map(row => row.periodEnd),
      history ? [active.periodEnd, expired.periodEnd] : [active.periodEnd]);
    assert.deepEqual(readings.filter(row => row.kind === 'period_total').map(row => row.metricId), [r2Meter]);
    assert.deepEqual(await queryMetrics(db, { history, connectionId: 'legacy', kinds: ['limit'], limit: 100 }), []);
  }
  const raw = await queryMetrics(db, { history: true, connectionId: 'legacy', includeSupersededEvidence: true, limit: 100 });
  assert.deepEqual(raw.filter(row => row.kind === 'limit').map(row => row.metricId).sort(), legacyLimits.sort());
});

test('Cloudflare chart discovery and samples skip legacy allowances on the same series', async () => {
  using database = fixture();
  const { db, point } = database;
  point('metric_current', 'legacy', workerLimit, '100');
  point('observations', 'verified', workerLimit, '100', { at: '2026-11-14T12:00:00.000Z' });
  point('observations', 'verified', 'cloudflare.r2_standard_included_class_a', '200');
  point('observations', 'verified', workerLimit, '30000000', { periodEnd: end });
  const resources = await loadProviderDashboardResources(db, 'cloudflare', [{ id: 'verified' }, { id: 'legacy' }]);
  assert.deepEqual(resources.map(row => row.connectionId), ['verified']);
  const interval = { fromDate: '2026-11-01', toDate: '2026-11-30',
    from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
  const result = await loadDashboardSeries(db, { resources, sections: [], interval, page: 1 });
  assert.deepEqual(result.series.map(row => [row.metricId, row.samples.map(sample => sample.value)]), [
    [workerLimit, ['30000000']]
  ]);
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
