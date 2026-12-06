import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { queryMetrics } from '../src/lib/server/data.ts';
import { historyRange, latestHistoryDate } from '../src/lib/server/history.ts';

test('Vercel history accepts the long Pacific day only after it has closed', () => {
  const before = Date.parse('2026-11-02T07:59:59.999Z');
  const closed = Date.parse('2026-11-02T08:00:00.000Z');
  assert.equal(latestHistoryDate('vercel',before),'2026-10-31');
  assert.equal(historyRange('2026-11-01','2026-11-01','vercel',before),null);
  assert.equal(latestHistoryDate('vercel',closed),'2026-11-01');
  assert.deepEqual(historyRange('2026-11-01','2026-11-01','vercel',closed),{first:'2026-11-01',last:'2026-11-01'});
});

test('history queries filter kind and window before pagination', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    for (const migration of ['0001_initial.sql','0013_collection_inventory.sql','0014_collection_history.sql','0015_cost_records.sql',
      '0037_reported_cost_dates.sql','0083_openrouter_activity_receipts.sql','0113_cloudflare_daily_meter_blocks.sql','0158_posthog_void_invoices.sql']) {
      sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + migration, import.meta.url), 'utf8'));
    }
    sqlite.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
      VALUES ('fixture-connection', 'fixture', 'Fixture', 'connected', '2026-01-01T00:00:00.000Z', 0);`);
    const put = sqlite.prepare(`INSERT INTO observations (connection_id, resource_id, metric_id, kind, value,
      unit, source, quality, coverage, completeness, observed_at)
      VALUES ('fixture-connection', 'account', ?, ?, '1', 'requests', 'fixture', 'manual', 'account', 'complete', ?)`);
    for (let i = 0; i < 1100; i += 1) put.run('unrelated-' + i, 'gauge', '2026-10-01T00:00:00.000Z');
    put.run('relevant-1', 'cost', '2026-09-01T00:00:00.000Z');
    put.run('relevant-2', 'cost', '2026-09-02T00:00:00.000Z');

    const db = {
      prepare(sql: string) {
        return {
          bind(...args: Array<string | number>) {
            return { all: async () => ({ results: sqlite.prepare(sql).all(...args) }) };
          }
        };
      }
    };
    const points = await queryMetrics(db, {
      history: true, kinds: ['cost'], window: { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' },
      limit: 1, offset: 1
    });
    assert.deepEqual(points.map((point) => point.metricId), ['relevant-1']);
  } finally {
    sqlite.close();
  }
});
