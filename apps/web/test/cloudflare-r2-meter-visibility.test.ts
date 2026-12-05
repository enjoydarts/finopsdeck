import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { visibleCloudflareAllowanceMetric, visibleCurrentCloudflareAllowanceMetric } from '../src/lib/server/cloudflare-allowance-evidence.ts';

test('Cloudflare ordinary usage views require a closed R2 evidence cutoff and leave the archive intact', () => {
  const sql = new DatabaseSync(':memory:');
  try {
    sql.exec(`CREATE TABLE metrics (id TEXT,metric_id TEXT,unit TEXT,value TEXT,kind TEXT,source TEXT,quality TEXT,
      coverage TEXT,completeness TEXT,currency TEXT,resource_id TEXT,period_start TEXT,period_end TEXT,observed_at TEXT,reset_at TEXT)`);
    const insert = sql.prepare(`INSERT INTO metrics VALUES (?,?,'requests','0','period_total','api','actual','account','unknown','',
      'account/billing-period/2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',?,'2026-12-06T16:00:00.000Z',NULL)`);
    const metric = 'cloudflare.r2_standard_metered_class_a';
    insert.run('legacy',metric,null);
    insert.run('closed',metric,'2026-12-05T00:00:00.000Z');
    insert.run('open',metric,'2026-12-07T00:00:00.000Z');
    insert.run('other','cloudflare.workers_standard_metered_requests',null);
    for (const condition of [visibleCloudflareAllowanceMetric,visibleCurrentCloudflareAllowanceMetric]) {
      assert.deepEqual(sql.prepare(`SELECT id FROM metrics m WHERE ${condition} ORDER BY id`).all().map(row=>row.id),['closed','other']);
    }
    assert.equal(sql.prepare('SELECT COUNT(*) AS total FROM metrics').get()?.total,4);
  } finally {
    sql.close();
  }
});
