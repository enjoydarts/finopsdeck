import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { anthropicAnalyticsCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCurrentForecasts } from '../src/lib/server/forecasts.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  for (const name of ['0001_initial', '0002_query_indexes', '0015_cost_records']) {
    db.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql', import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at) VALUES
    ('a','anthropic','Main','connected','2024-01-01T00:00:00.000Z',0),
    ('b','anthropic','Other','connected','2024-01-01T00:00:00.000Z',0),
    ('c','vercel','Fixed-fee report','connected','2024-01-01T00:00:00.000Z',0)`);
  return db;
}

function snapshot(db: DatabaseSync, connection: string, metric: string, day: number, value: string,
  collectedAt = day + 1, completeness = 'complete', hour = '12', options: {
    source?: string; revision?: string | null; key?: string; currency?: string; billed?: string;
  } = {}) {
  const date = (d: number) => '2024-02-' + String(d).padStart(2, '0');
  const observedAt = date(collectedAt) + 'T' + hour + ':00:00.000Z';
  const start = date(day) + 'T00:00:00.000Z';
  const end = date(day + 1) + 'T00:00:00.000Z';
  db.prepare(`INSERT INTO observations (connection_id, resource_id, metric_id, kind, value, unit, currency, source,
    quality, coverage, completeness, observed_at, period_start, period_end)
    VALUES (?, 'account', ?, 'cost', ?, 'money', 'USD', 'api', 'actual', 'account', ?, ?, ?, ?)`)
    .run(connection, metric, value, completeness, observedAt, start, end);
  db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,mapping_version,source_type,source_ref,
    billing_currency,charge_period_start,charge_period_end,reported_cost,billed_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,?,?,'provider_api',?,?,?,?,?, ?,?,'daily','account',?,?)`)
    .run(connection, options.key ?? JSON.stringify([metric, start, observedAt]),
      options.revision === undefined ? observedAt : options.revision, metric.split('.')[0] + '/1',
      options.source ?? anthropicAnalyticsCostRef, options.currency ?? 'USD', start, end,
      options.billed === undefined ? value : null, options.billed ?? null, metric, completeness, observedAt);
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
  assert.equal(report.rows[0]?.sourceRef, anthropicAnalyticsCostRef);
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

test('a newer compatibility report keeps the day out of the forecast', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '2');
  snapshot(db, 'a', 'anthropic.daily_cost', 2, '500', 4, 'complete', '14', {
    source: 'https://platform.claude.com/docs/en/api/beta/organization/analytics/cost_report/list'
  });
  const [row] = (await load(db)).rows;
  assert.equal(row?.reason, 'incomplete_history');
  assert.equal(row?.forecast, null);
  assert.equal(row?.observedDays, 2);
});

test('unproved, precutoff, billed-only and non-USD readings supply no comparable amount', async () => {
  using db = database();
  snapshot(db, 'a', 'anthropic.daily_cost', 1, '100', 2, 'complete', '12', { revision: null });
  snapshot(db, 'a', 'anthropic.daily_cost', 2, '100', 3, 'complete', '12', { revision: '2024-02-02T23:59:59.000Z' });
  snapshot(db, 'a', 'anthropic.daily_cost', 3, '100', 4, 'complete', '12', { billed: '100' });
  snapshot(db, 'a', 'anthropic.daily_cost', 4, '100', 5, 'complete', '12', { currency: 'EUR' });
  const [row] = (await load(db, '2024-02-05T17:00:00.000Z')).rows;
  assert.equal(row?.reason, 'incomplete_history');
  assert.equal(row?.observedDays, 0);
});

test('equal-ranked duplicate evidence cannot become a forecast input', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '0');
  assert.deepEqual((await load(db)).rows[0]?.forecast, { amount: '0', currency: 'USD' });
  db.exec(`INSERT INTO cost_records SELECT connection_id, 'duplicate', source_revision, mapping_version, focus_input_version,
    source_type, source_ref, billing_account_key, billing_currency, billing_period_start, billing_period_end, charge_period_start,
    charge_period_end, billed_cost, effective_cost, list_cost, contracted_cost, '90', estimated_cost, manual_cost, service_name,
    resource_id, metric_id, grain, scope, completeness, observed_at
    FROM cost_records WHERE charge_period_start = '2024-02-02T00:00:00.000Z'`);
  const [row] = (await load(db)).rows;
  assert.equal(row?.forecast, null);
  assert.equal(row?.observedDays, 2);
});

test('raw observations without ledger provenance cannot fill a forecast gap', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '2');
  db.exec("DELETE FROM cost_records WHERE charge_period_start = '2024-02-02T00:00:00.000Z'");
  const [row] = (await load(db)).rows;
  assert.equal(row?.reason, 'incomplete_history');
  assert.equal(row?.observedDays, 2);
});
