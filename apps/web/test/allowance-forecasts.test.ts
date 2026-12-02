import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/types.ts';
import { mapProviderQuotaWindows } from '../../../packages/providers/src/quota-mapping.ts';
import * as forecasts from '../src/lib/server/allowance-forecasts.ts';
import { quotaWindowWrites } from '../src/lib/server/quota-windows.ts';

const metricId = 'turso.organization_rows_read';
const accountId = 'b79542b8-4957-41a0-9a1a-804c0905ea45';
const connectionId = 'turso';
const scopeId = 'organization/scope';
const windowStart = '2028-02-01T00:00:00.000Z';
const resetAt = '2028-03-01T00:00:00.000Z';
const at = (date: number, time = '00:10') => '2028-02-' + String(date).padStart(2, '0') + 'T' + time + ':00.000Z';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_initial', '0016_quota_windows', '0054_allowance_forecast_samples']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql', import.meta.url), 'utf8'));
  }
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token) VALUES
    ('turso','turso','Scope','connected','2028-01-01',0,'lease'),
    ('other','turso','Other','connected','2028-01-01',0,'lease')`);
  const db = { prepare(sql: string) {
    return { bind(...args: SQLInputValue[]) {
      return {
        all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
        run: () => sqlite.prepare(sql).run(...args)
      };
    } };
  } } as unknown as D1Database;

  function collect(observedAt: string, used: string, options: {
    id?: string; org?: string; plan?: string; limit?: string; lease?: string; generation?: number;
    missingPlan?: boolean; missingUsage?: boolean;
  } = {}) {
    const id = options.id ?? connectionId;
    const job = { connectionId: id, leaseToken: options.lease ?? 'lease', generation: options.generation ?? 0 };
    const common = { source: 'api', quality: 'actual', completeness: 'complete', observedAt } as const;
    const points: ProviderObservation[] = [];
    if (!options.missingUsage) points.push({ ...common, metricId, resourceId: scopeId, value: used, kind: 'period_total',
      unit: 'rows', coverage: 'account', periodStart: windowStart, periodEnd: resetAt, resetAt, quotaAccountId: options.org ?? accountId });
    if (!options.missingPlan) points.push(
      { ...common, metricId: 'turso.subscription_active_plan', resourceId: scopeId + '/plan/' + (options.plan ?? 'starter') + '/term/monthly',
        value: '1', kind: 'gauge', unit: 'count', coverage: 'resource' },
      { ...common, metricId: 'turso.subscription_overages_enabled', resourceId: scopeId, value: '0', kind: 'gauge', unit: 'count', coverage: 'account' },
      { ...common, metricId: 'turso.active_plan_rows_read_limit', resourceId: scopeId, value: options.limit ?? '100',
        kind: 'limit', unit: 'rows', coverage: 'account', quotaLimitKind: 'finite', periodStart: windowStart, periodEnd: resetAt, resetAt });
    const quotas = mapProviderQuotaWindows('turso',id,points);
    for (const statement of [...forecasts.allowanceSampleWrites(db, job, quotas, points), ...quotaWindowWrites(db, job, quotas)]) {
      statement.run();
    }
  }
  const forecast = (now: string, id = connectionId) => forecasts.loadAllowanceForecasts(db, { now: new Date(now), connectionId: id });
  const close = { [Symbol.dispose]: () => sqlite.close() };
  return { sqlite, collect, forecast, close };
}

test('forecasts the row allowance from consecutive in-scope daily changes and the latest receipt', async () => {
  const { sqlite, collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
  collect(at(4, '12:10'), '45');
  const [row] = (await forecast(at(4, '12:11'))).rows;
  assert.equal(row?.reason, 'projected');
  assert.equal(row?.projectedLimitAt, at(10));
  assert.equal(row?.observedDays, 3);
  assert.equal(row?.dailyUsage, '10');
  assert.equal(row?.observedAt, at(4, '12:10'));
  assert.equal(row?.resetAt, resetAt);
  assert.deepEqual(row?.scenarioRange, { earliestAt: at(10), latestAt: at(10) });
  assert.equal(row?.backtest?.meanAbsoluteError, '0');
  assert.equal(row?.projectedOverageCost, null);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM allowance_forecast_samples').get()?.count, 4);
});

test('separates organization, plan, connection and generation and breaks on a corrected counter', async () => {
  const { sqlite, collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
  collect(at(4, '01:10'), '91', { id: 'other' });
  assert.equal((await forecast(at(4, '01:11'), 'other')).rows[0]?.reason, 'insufficient_history');
  collect(at(4, '02:10'), '70');
  collect(at(4, '03:10'), '65'); // Above the day's first sample, below the last receipt.
  assert.equal((await forecast(at(4, '03:11'))).rows[0]?.observedDays, 0);
  for (const day of [5, 6, 7, 8]) collect(at(day), String(60 + day));
  assert.equal((await forecast(at(8, '00:11'))).rows[0]?.reason, 'below_limit');
  collect(at(8, '01:10'), '70', { plan: 'scaler' });
  collect(at(8, '02:10'), '72', { plan: 'starter' });
  assert.equal((await forecast(at(8, '02:11'))).rows[0]?.observedDays, 0);
  collect(at(9), '75', { org: '79129592-0fed-4cf5-92dd-175266ecea43' });
  assert.equal((await forecast(at(9, '00:11'))).rows[0]?.observedDays, 0);
  sqlite.exec("UPDATE connections SET generation=1 WHERE id='turso'");
  assert.equal((await forecast(at(9, '00:20'))).rows[0]?.reason, 'insufficient_history');
  collect(at(9, '00:21'), '80', { generation: 1, lease: 'expired' });
  assert.equal((await forecast(at(9, '00:22'))).rows[0]?.observedAt, at(9));
});

test('a missed day, stale receipt and reset remain separate from explicit zero usage', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [24, 25, 27]) collect(at(day), '0');
  assert.equal((await forecast(at(27, '00:11'))).rows[0]?.reason, 'insufficient_history');
  for (const day of [28, 29]) collect(at(day), '0');
  assert.equal((await forecast(at(29, '00:11'))).rows[0]?.reason, 'insufficient_history');
  collect(at(29, '01:11'), '100');
  assert.equal((await forecast(at(29, '01:12'))).rows[0]?.reason, 'at_limit');
  assert.equal((await forecast(at(29, '03:12'))).rows[0]?.reason, 'stale');
  assert.deepEqual((await forecast(resetAt)).rows, []);
});

test('four explicit zero snapshots yield no burn, and a crossing exactly at the leap-month reset is excluded', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [25, 26, 27, 28]) collect(at(day, '00:00'), '0');
  assert.equal((await forecast(at(28, '00:01'))).rows[0]?.reason, 'no_usage');
  const other = fixture();
  using _otherClose = other.close;
  for (const day of [26, 27, 28, 29]) other.collect(at(day, '00:00'), String((day - 20) * 10));
  const [row] = (await other.forecast(at(29, '00:01'))).rows;
  assert.equal(row?.reason, 'below_limit');
  assert.equal(row?.projectedLimitAt, null);
});

test('normalizes scenario rates and retrospective error for uneven observation times', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3]) collect(at(day), String((day - 1) * 10));
  collect(at(4, '12:10'), '50');
  const [row] = (await forecast(at(4, '12:11'))).rows;
  assert.equal(row?.projectedLimitAt, at(8));
  assert.deepEqual(row?.scenarioRange, { earliestAt: at(7), latestAt: at(9, '12:10') });
  assert.deepEqual(row?.backtest, { scoredDays: 1, meanAbsoluteError: '10' });
});

test('keeps exact integer counters and discards daily evidence outside its bounded retention window', async () => {
  const { sqlite, collect, forecast, close } = fixture();
  using _close = close;
  for (let day = 1; day <= 15; day++) {
    collect(at(day), String(10n ** 24n + BigInt(day)), { limit: String(10n ** 24n + 20n) });
  }
  assert.equal((await forecast(at(15,'00:11'))).rows[0]?.projectedLimitAt,at(20));
  assert.deepEqual(sqlite.prepare('SELECT count(*) AS count, min(sample_day) AS first FROM allowance_forecast_samples').get(),
    Object.assign(Object.create(null), { count: 9, first: '2028-02-07' }));
});

test('independent proof of a counter reset or plan change invalidates history during a partial collection', async () => {
  for (const partial of [{ missingPlan: true }, { missingUsage: true, plan: 'scaler' }]) {
    const { collect, forecast, close } = fixture();
    using _close = close;
    for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
    assert.equal((await forecast(at(4,'00:11'))).rows[0]?.reason,'projected');
    collect(at(4,'01:10'),'35',partial);
    assert.equal((await forecast(at(4,'01:11'))).rows[0]?.reason,'insufficient_history');
    collect(at(4,'02:10'),'45');
    assert.equal((await forecast(at(4,'02:11'))).rows[0]?.observedDays,0);
  }
});

test('a newer partial increase cannot conceal a subsequent decrease', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
  collect(at(4,'00:20'),'40',{missingPlan:true});
  assert.equal((await forecast(at(4,'00:21'))).rows[0]?.reason,'projected');
  collect(at(4,'01:10'),'70',{missingPlan:true});
  assert.equal((await forecast(at(4,'01:11'))).rows[0]?.reason,'insufficient_history');
  collect(at(4,'02:10'),'55');
  assert.equal((await forecast(at(4,'02:11'))).rows[0]?.observedDays,0);
});
