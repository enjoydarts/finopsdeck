import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadCurrentForecasts } from '../src/lib/server/forecasts.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  for (const name of ['0001_initial', '0002_query_indexes']) {
    db.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql', import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at) VALUES
    ('a','anthropic','Main','connected','2024-01-01T00:00:00.000Z',0),
    ('b','anthropic','Other','connected','2024-01-01T00:00:00.000Z',0),
    ('c','vercel','Fixed-fee report','connected','2024-01-01T00:00:00.000Z',0)`);
  return db;
}

function snapshot(db: DatabaseSync, connection: string, metric: string, day: number, value: string,
  collectedAt = day + 1, completeness = 'complete', hour = '12') {
  const date = (d: number) => '2024-02-' + String(d).padStart(2, '0');
  db.prepare(`INSERT INTO observations (connection_id, resource_id, metric_id, kind, value, unit, currency, source,
    quality, coverage, completeness, observed_at, period_start, period_end)
    VALUES (?, 'account', ?, 'cost', ?, 'money', 'USD', 'api', 'actual', 'account', ?, ?, ?, ?)`)
    .run(connection, metric, value, completeness,
      date(collectedAt) + 'T' + hour + ':00:00.000Z', date(day) + 'T00:00:00.000Z', date(day + 1) + 'T00:00:00.000Z');
}

function load(db: DatabaseSync, now = '2024-02-04T17:00:00.000Z', connectionId?: string) {
  const adapter = { prepare(sql: string) {
    return { bind(...params: (string | number | null)[]) {
      return { all: async () => ({ results: db.prepare(sql).all(...params) }) };
    } };
  } } as unknown as D1Database;
  return loadCurrentForecasts(adapter, { now: new Date(now), connectionId });
}

test('projects eligible usage only and replaces each revised day without assuming missing usage', async () => {
  using db = database();
  for (const day of [1, 2, 3]) {
    snapshot(db, 'a', 'anthropic.daily_cost', day, '1');
    snapshot(db, 'c', 'vercel.daily_billed_cost', day, '10');
  }
  snapshot(db, 'a', 'anthropic.daily_cost', 2, '4', 4, 'complete', '14');
  snapshot(db, 'a', 'anthropic.daily_cost', 4, '50', 4, 'complete', '16');
  snapshot(db, 'b', 'anthropic.daily_cost', 1, '0');
  snapshot(db, 'b', 'anthropic.daily_cost', 3, '1');

  const report = await load(db);
  assert.equal(report.periodStart, '2024-02-01');
  assert.equal(report.periodEnd, '2024-03-01');
  assert.equal(report.rows.length, 2);
  assert.deepEqual(report.rows.find(r => r.connectionId === 'a')?.forecast, { amount: '58', currency: 'USD' });
  assert.equal(report.rows.find(r => r.connectionId === 'a')?.observedThrough, '2024-02-04');
  assert.equal(report.rows.find(r => r.connectionId === 'a')?.lastObservedAt, '2024-02-04T14:00:00.000Z');
  assert.equal(report.rows.find(r => r.connectionId === 'b')?.reason, 'incomplete_history');
  assert.equal(report.rows.find(r => r.connectionId === 'b')?.observedDays, 2);
  assert.deepEqual((await load(db, undefined, 'b')).rows.map(r => r.connectionId), ['b']);
});

test('withholds a forecast if its most recent revision is partial or its daily data is stale', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '1');
  snapshot(db, 'a', 'anthropic.daily_cost', 1, '12', 4, 'partial', '14');
  const report = await load(db);
  assert.equal(report.rows[0]?.reason, 'incomplete_history');
  assert.equal(report.rows[0]?.forecast, null);
  const stale = await load(db, '2024-02-06T17:00:00.000Z');
  assert.equal(stale.rows[0]?.reason, 'stale_history');
  assert.equal(stale.rows[0]?.forecast, null);
  assert.equal(stale.rows[0]?.observedDays, 2);
  assert.equal(stale.rows[0]?.scenarioRange, null);
  assert.equal(stale.rows[0]?.backtest, null);
});

test('monthly forecast exposes an original-currency scenario and preceding-days-only backtest', async () => {
  using db = database();
  for (const day of [5,3,1,4,2]) snapshot(db, 'a', 'anthropic.daily_cost', day, String(day));
  const report = await load(db, '2024-02-06T17:00:00.000Z', 'a');
  assert.equal(report.rows[0]?.observedDays, 5);
  assert.deepEqual(report.rows[0]?.forecast, {amount:'87',currency:'USD'});
  assert.deepEqual(report.rows[0]?.scenarioRange, {low:{amount:'39',currency:'USD'},high:{amount:'135',currency:'USD'}});
  assert.deepEqual(report.rows[0]?.backtest, {scoredDays:2,meanAbsoluteError:{amount:'2.25',currency:'USD'}});
});
