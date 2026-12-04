import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { cloudflareDailyMeterBlockWrites } from '../src/lib/server/cloudflare-meter-revisions.ts';
import { countMetrics, queryMetrics } from '../src/lib/server/data.ts';
import { loadDashboardSeries, loadProviderDashboardResources } from '../src/lib/server/provider-dashboard.ts';

const day = '2026-11-05';
const beforeBlock = '2026-11-06T01:00:00.000Z';
const blockedAt = '2026-11-06T02:00:00.000Z';
const afterBlock = '2026-11-06T03:00:00.000Z';
const d1Meter = 'cloudflare.daily_d1_metered_rows_read';
const kvMeter = 'cloudflare.daily_kv_metered_keys_read';
const interval = { fromDate: '2026-11-01', toDate: '2026-11-29',
  from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T00:00:00.000Z' };
const lease = { connectionId: 'affected', generation: 3, leaseToken: 'lease' };

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,generation,lease_token) VALUES
    ('affected','cloudflare','Affected','connected','',0,3,'lease'),
    ('other','cloudflare','Other','connected','',0,3,'lease')`);
  function prepare(query: string, args: SQLInputValue[] = []) {
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      all: () => ({ results: sql.prepare(query).all(...args) }),
      run: () => sql.prepare(query).run(...args),
      first: (column?: string) => {
        const row = sql.prepare(query).get(...args);
        return column ? row?.[column] ?? null : row ?? null;
      }
    };
  }
  const db = { prepare, batch: (statements: ReturnType<typeof prepare>[]) => statements.map(statement => statement.all()) };
  function point(connection: string, metric: string, observedAt: string, value: string, reportedDate = day) {
    const start = reportedDate + 'T00:00:00.000Z';
    const end = new Date(Date.parse(start) + 86_400_000).toISOString();
    sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
      observed_at,period_start,period_end,reported_date) VALUES (?,'account',?,'period_total',?,?,'api','actual','account','complete',?,?,?,?)`)
      .run(connection, metric, value, metric === d1Meter ? 'rows' : 'count', observedAt, start, end, reportedDate);
  }
  return { db: db as unknown as D1Database, point, sql, [Symbol.dispose]: () => sql.close() };
}

test('a Cloudflare daily meter block hides its connection and day through the blocked receipt', async () => {
  using database = fixture();
  const { db, point, sql } = database;
  point('affected', d1Meter, beforeBlock, '17');
  point('affected', d1Meter, blockedAt, '18');
  point('affected', d1Meter, beforeBlock, '34', '2026-11-04');
  point('affected', kvMeter, beforeBlock, '22');
  point('other', d1Meter, beforeBlock, '9');
  sql.prepare('INSERT INTO cloudflare_daily_meter_blocks VALUES (?,?,?,?)').run('affected', d1Meter, day, blockedAt);

  const history = { providerId: 'cloudflare', history: true };
  const currentHistory = await queryMetrics(db, { ...history, limit: 10 });
  assert.deepEqual(currentHistory.map(({ value }) => value).sort(), ['22', '34', '9']);
  assert.equal(await countMetrics(db, history), 3);
  const raw = await queryMetrics(db, { ...history, includeSupersededEvidence: true, limit: 10 });
  assert.deepEqual(raw.map(({ value }) => value).sort(), ['17', '18', '22', '34', '9']);

  const chart = { connectionId: 'affected', sections: [], interval, page: 1 };
  const series = (await loadDashboardSeries(db, chart)).series;
  assert.deepEqual(series.map(({ metricId, samples }) => [metricId, samples.map(({ value }) => value)]), [
    [d1Meter, ['34']], [kvMeter, ['22']]
  ]);
  point('affected', d1Meter, afterBlock, '18');
  assert.deepEqual((await loadDashboardSeries(db, chart)).series.find(row => row.metricId === d1Meter)?.samples
    .map(({ value }) => value), ['34', '18']);
});

test('a blocked-only Cloudflare daily meter cannot create a chart card or dashboard resource', async () => {
  using database = fixture();
  const { db, point, sql } = database;
  point('affected', d1Meter, beforeBlock, '42');
  sql.prepare('INSERT INTO cloudflare_daily_meter_blocks VALUES (?,?,?,?)').run('affected', d1Meter, day, blockedAt);
  const connections = [{ id: 'affected' }];
  assert.deepEqual(await loadProviderDashboardResources(db, 'cloudflare', connections), []);
  assert.deepEqual((await loadDashboardSeries(db, { providerId: 'cloudflare', connections, sections: [], interval, page: 1 })).series, []);
});

test('daily blocker receipts keep only the newest explicit Cloudflare evidence from the matching lease', async () => {
  using database = fixture();
  const { db, sql } = database;
  const page = { cloudflareDailyMeterBlock: { reportedDate: day, metricIds: [d1Meter, d1Meter, 'other', kvMeter] } };
  assert.deepEqual(cloudflareDailyMeterBlockWrites(db, lease, {}, blockedAt), []);
  assert.deepEqual(cloudflareDailyMeterBlockWrites(db, lease, {
    cloudflareDailyMeterBlock: { reportedDate: day, metricIds: ['cloudflare.daily_d1_billed_usage_cost'] }
  }, blockedAt), []);
  const select = sql.prepare('SELECT metric_id, observed_at FROM cloudflare_daily_meter_blocks ORDER BY metric_id');
  const writes = cloudflareDailyMeterBlockWrites(db, lease, page, blockedAt);
  assert.equal(writes.length, 1);
  await writes[0]!.run();
  for (const statement of cloudflareDailyMeterBlockWrites(db, lease, page, beforeBlock)) await statement.run();
  for (const statement of cloudflareDailyMeterBlockWrites(db, { ...lease, leaseToken: 'expired' }, page, afterBlock)) {
    await statement.run();
  }
  assert.deepEqual(select.all().map(Object.values), [[d1Meter, blockedAt], [kvMeter, blockedAt]]);
  const retry = { cloudflareDailyMeterBlock: { reportedDate: day, metricIds: [kvMeter] } };
  for (const statement of cloudflareDailyMeterBlockWrites(db, lease, retry, afterBlock)) await statement.run();
  assert.deepEqual(select.all().map(Object.values), [[d1Meter, blockedAt], [kvMeter, afterBlock]]);
});

test('manual history can block only the pending report day', async () => {
  using database = fixture();
  const { db, sql } = database;
  const history = { ...lease, historyDate: day };
  const page = { cloudflareDailyMeterBlock: { reportedDate: day, metricIds: [d1Meter] } };
  const select = sql.prepare('SELECT observed_at FROM cloudflare_daily_meter_blocks');
  async function block(at: string) {
    for (const statement of cloudflareDailyMeterBlockWrites(db, history, page, at)) await statement.run();
  }
  await block(beforeBlock);
  assert.deepEqual(select.all(), []);
  sql.prepare(`INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('affected',?,?,'pending')`).run(day,day);
  await block(blockedAt);
  assert.deepEqual(select.all().map(Object.values), [[blockedAt]]);
  sql.exec("UPDATE connection_backfills SET next_date = '2026-11-06'");
  await block(afterBlock);
  assert.deepEqual(select.all().map(Object.values), [[blockedAt]]);
});
