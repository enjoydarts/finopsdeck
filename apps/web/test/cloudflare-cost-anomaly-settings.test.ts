import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import * as settings from '../src/lib/server/cost-anomaly-notification-settings.ts';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const connect = sqlite.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?,?,?,'connected','2026-11-01',0)`);
  connect.run('cf-a', 'cloudflare', 'Cloudflare A');
  connect.run('cf-b', 'cloudflare', 'Cloudflare B');
  connect.run('oci', 'oci', 'OCI');
  const db = {
    prepare(query: string) {
      const statement = sqlite.prepare(query);
      return {
        first: async () => statement.get() ?? null,
        bind: (...values: SQLInputValue[]) => ({ first: async () => statement.get(...values) ?? null })
      };
    }
  } as unknown as D1Database;
  return { db, sqlite, [Symbol.dispose]: () => sqlite.close() };
}

test('selecting and clearing a Cloudflare monitor preserves notification and OCI settings', async () => {
  using f = fixture();
  assert.equal(await settings.setCostAnomalyNotifications(f.db, true, 'oci', true), true);
  assert.equal(await settings.getCloudflareCostAnomalyConnection(f.db), null);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a'), true);
  assert.equal(await settings.getCloudflareCostAnomalyConnection(f.db), 'cf-a');
  for (const id of ['oci', 'missing']) {
    assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, id), false);
    assert.equal(await settings.getCloudflareCostAnomalyConnection(f.db), 'cf-a');
  }
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-b'), true);
  assert.equal(await settings.getCloudflareCostAnomalyConnection(f.db), 'cf-b');
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, null), true);
  assert.equal(await settings.getCloudflareCostAnomalyConnection(f.db), null);
  assert.deepEqual(await settings.getCostAnomalyNotificationSettings(f.db), {
    enabled: true, ociConnectionId: 'oci', ociDimensionDigestEnabled: true
  });
});

test('changing notification settings leaves the Cloudflare monitor selected until its connection is deleted', async () => {
  using f = fixture();
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a'), true);
  assert.equal(await settings.setCostAnomalyNotifications(f.db, false, 'oci', true), true);
  assert.equal(await settings.getCloudflareCostAnomalyConnection(f.db), 'cf-a');
  f.sqlite.prepare('DELETE FROM connections WHERE id = ?').run('cf-a');
  assert.equal(await settings.getCloudflareCostAnomalyConnection(f.db), null);
  assert.deepEqual(await settings.getCostAnomalyNotificationSettings(f.db), {
    enabled: false, ociConnectionId: 'oci', ociDimensionDigestEnabled: true
  });
});
