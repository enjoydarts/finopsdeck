import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadMeasurements } from '../src/lib/server/measurements.ts';

test('usage pagination counts activity separately from limits, sorts the whole result and clamps deep links', async () => {
  using sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_initial.sql', '0013_collection_inventory.sql', '0014_collection_history.sql', '0015_cost_records.sql',
    '0037_reported_cost_dates.sql', '0080_moonshot_wallet_receipts.sql', '0083_openrouter_activity_receipts.sql',
    '0113_cloudflare_daily_meter_blocks.sql', '0124_issued_forecast_samples.sql', '0158_posthog_void_invoices.sql']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + name, import.meta.url), 'utf8'));
  }
  sqlite.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
    VALUES ('test', 'fixture', 'Fixture', 'connected', '2026-01-01T00:00:00.000Z', 0)`);
  const put = sqlite.prepare(`INSERT INTO metric_current (connection_id, resource_id, metric_id, kind, value,
    unit, source, quality, coverage, completeness, observed_at)
    VALUES ('test', 'account', ?, ?, '1', 'requests', 'fixture', 'manual', 'account', 'complete', ?)`);
  for (let i = 0; i < 103; i++) {
    put.run(String(i), 'gauge', new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString());
  }
  put.run('limit', 'limit', '2026-01-01T00:00:00.000Z');
  const db = {
    prepare(query: string) {
      const stmt = sqlite.prepare(query);
      return { bind: (...args: SQLInputValue[]) => ({
        all: () => ({results: stmt.all(...args)}),
        first: (key: string) => stmt.get(...args)?.[key]
      }) };
    }
  } as unknown as D1Database;
  const load = (params = '') => loadMeasurements(db, 'UTC', new URLSearchParams(params), 'usage');
  const newest = await load();
  assert.deepEqual([newest.total, newest.rows.length, newest.rows[0]?.metricId, newest.hasNext], [103, 100, '102', true]);
  const oldest = await load('sort=oldest&page=5000');
  assert.deepEqual([oldest.currentPage, oldest.total, oldest.hasNext, oldest.rows.map(row => row.metricId)], [2, 103, false, ['100', '101', '102']]);
  const limits = await load('view=limits');
  assert.deepEqual([limits.total, limits.rows[0]?.kind], [1, 'limit']);
});
