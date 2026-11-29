import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

test('D1 project allocations reject over-allocation without changing an existing share', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const migration of ['0001_initial.sql', '0003_projects.sql']) {
      db.exec(readFileSync(new URL('../../../packages/db/migrations/' + migration, import.meta.url), 'utf8'));
    }
    db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
      VALUES ('connection', 'anthropic', 'Connection', 'connected', '2026-11-29T00:00:00.000Z', 0)`);
    db.exec("INSERT INTO projects (id, name) VALUES ('a', 'Alpha'), ('b', 'Beta')");
    const assign = db.prepare(`INSERT INTO project_allocations (connection_id, project_id, weight_bps)
      VALUES ('connection', ?, ?) ON CONFLICT(connection_id, project_id) DO UPDATE SET weight_bps = excluded.weight_bps`);
    assign.run('a', 7500);
    assign.run('b', 2500);
    assert.throws(() => assign.run('b', 2501), /allocation/i);
    const shares = db.prepare('SELECT weight_bps FROM project_allocations ORDER BY project_id').all();
    assert.deepEqual(shares.map((row) => row.weight_bps), [7500, 2500]);
  } finally {
    db.close();
  }
});
