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

test('automatic Cloudflare Billing is opt-in and a legacy form preserves it only for the same connection', async () => {
  using f = fixture();
  const read = () => settings.getCloudflareDailyBillingSettings(f.db);
  assert.deepEqual(await read(), { connectionId: null, enabled: false, lastAttempt: null });
  assert.equal(await settings.setCostAnomalyNotifications(f.db, true, 'oci', true), true);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a'), true);
  assert.equal((await read()).enabled, false);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a', true), true);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a'), true);
  assert.equal((await read()).enabled, true);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'oci', true), false);
  assert.deepEqual(await read(), { connectionId: 'cf-a', enabled: true, lastAttempt: null });
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a', false), true);
  assert.equal((await read()).enabled, false);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a', true), true);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-b'), true);
  assert.equal((await read()).enabled, false);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a', true), true);
  assert.equal((await read()).enabled, true);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, null, true), true);
  assert.deepEqual(await read(), { connectionId: null, enabled: false, lastAttempt: null });
  assert.deepEqual(await settings.getCostAnomalyNotificationSettings(f.db), {
    enabled: true, ociConnectionId: 'oci', ociDimensionDigestEnabled: true
  });
});

test('last attempt belongs to the selected connection and a stale running attempt is displayed as failed', async () => {
  using f = fixture();
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a', true), true);
  const insert = f.sqlite.prepare(`INSERT INTO cloudflare_daily_billing_run
    (id,connection_id,generation,lease_token,charge_date,started_at,finished_at,state)
    VALUES (1,?,0,?,'2026-12-01','2026-12-02T06:00:00.000Z',NULL,'running')`);
  insert.run('cf-a', 'e2000000-0000-4000-8000-000000000001');
  const fresh = await settings.getCloudflareDailyBillingSettings(f.db, Date.parse('2026-12-02T06:09:59.999Z'));
  assert.deepEqual(fresh.lastAttempt, {
    state: 'running', chargeDate: '2026-12-01', startedAt: '2026-12-02T06:00:00.000Z', finishedAt: null
  });
  const stale = await settings.getCloudflareDailyBillingSettings(f.db, Date.parse('2026-12-02T06:10:00.000Z'));
  assert.equal(stale.lastAttempt?.state, 'failed');
  f.sqlite.exec("UPDATE cloudflare_daily_billing_run SET finished_at='2026-12-02T06:00:06.000Z',state='recorded'");
  const recorded = await settings.getCloudflareDailyBillingSettings(f.db, Date.parse('2026-12-02T06:10:00.000Z'));
  assert.equal(recorded.lastAttempt?.state, 'recorded');
  assert.equal(recorded.lastAttempt?.finishedAt, '2026-12-02T06:00:06.000Z');
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-b', true), true);
  assert.equal((await settings.getCloudflareDailyBillingSettings(f.db)).lastAttempt, null);
});
