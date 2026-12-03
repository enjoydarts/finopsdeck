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

test('OpenRouter selection cancels only the former monitor’s pending work and preserves its consumed day', async () => {
  using f = fixture();
  const read = () => settings.getOpenRouterCostAnomalyConnection(f.db);
  const select = (id: string | null) => settings.setOpenRouterCostAnomalyConnection(f.db, id);
  const metric = 'openrouter.daily_inference_cost';
  f.sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('router-a','openrouter','Router A','connected','2026-11-01',0),
    ('router-b','openrouter','Router B','connected','2026-11-01',0)`);
  assert.equal(await read(), null);
  assert.equal(await settings.setCostAnomalyNotifications(f.db, true, 'oci', true), true);
  assert.equal(await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a', true), true);
  assert.equal(await select('router-a'), true);
  for (const id of ['cf-a','missing']) assert.equal(await select(id), false);
  assert.equal(await read(), 'router-a');
  f.sqlite.prepare(`INSERT INTO cost_anomaly_progress (connection_id,metric_id,currency,last_assessed_day,
    last_assessed_generation,pending_day,pending_generation,pending_token,pending_at,pending_source_record_key,
    pending_source_revision,pending_reported_cost) VALUES ('router-a',?,'USD','2026-11-01',0,'2026-11-02',0,
    'pending','2026-11-03','source','2026-11-03','2.05')`).run(metric);
  const insertIncident = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day)
    VALUES (?,?,?,'USD','2026-11-01','2026-11-02','{"kind":"spike","expected":"1","observed":"3"}','1','2026-11-01')`);
  insertIncident.run('first','router-a',metric);
  insertIncident.run('other','router-b',metric);
  f.sqlite.exec(`INSERT INTO notification_channels (kind,revision,encrypted) VALUES ('slack','1',''),('discord','1','');
    INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at,state) VALUES
      ('slack','first','en','UTC',0,'pending'),('discord','first','en','UTC',0,'sent'),('slack','other','en','UTC',0,'pending')`);
  const work = () => f.sqlite.prepare(`SELECT last_assessed_day,last_assessed_generation,pending_day,pending_generation,
    pending_token,pending_at,pending_source_record_key,pending_source_revision,pending_reported_cost
    FROM cost_anomaly_progress WHERE connection_id='router-a'`).get()!;
  assert.equal(await select('router-a'), true);
  assert.equal(work().pending_token, 'pending');
  assert.equal(await select('router-b'), true);
  assert.deepEqual(Object.values(work()), ['2026-11-01',0,null,null,null,null,null,null,null]);
  const outbox = f.sqlite.prepare('SELECT anomaly_incident_id,channel,state FROM notification_outbox ORDER BY id');
  assert.deepEqual(outbox.all().map(row => Object.values(row)), [['first','discord','sent'],['other','slack','pending']]);
  assert.equal(await select(null), true);
  assert.equal(await read(), null);
  assert.equal(outbox.all().length, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM cost_anomaly_incidents').get()?.n, 2);
  assert.equal(await select('router-b'), true);
  f.sqlite.exec("DELETE FROM connections WHERE id='router-b'");
  assert.equal(await read(), null);
  assert.equal((await settings.getCloudflareDailyBillingSettings(f.db)).enabled, true);
  assert.deepEqual(await settings.getCostAnomalyNotificationSettings(f.db), {
    enabled: true, ociConnectionId: 'oci', ociDimensionDigestEnabled: true
  });
});

test('Moonshot selection cancels the former monitor’s pending work while retaining payer watermarks and incidents', async () => {
  using f = fixture();
  const read = () => settings.getMoonshotCostAnomalyConnection(f.db);
  const select = (id: string | null) => settings.setMoonshotCostAnomalyConnection(f.db, id);
  const metric = 'moonshot.daily_billed_fee';
  f.sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('moon-a','moonshot','Moonshot A','connected','2026-11-01',0),
    ('moon-b','moonshot','Moonshot B','connected','2026-11-01',0),
    ('router','openrouter','Router','connected','2026-11-01',0)`);
  assert.equal(await read(), null);
  await settings.setCostAnomalyNotifications(f.db, true, 'oci', true);
  await settings.setCloudflareCostAnomalyConnection(f.db, 'cf-a', true);
  await settings.setOpenRouterCostAnomalyConnection(f.db, 'router');
  assert.equal(await select('moon-a'), true);
  for (const id of ['oci','router','missing']) assert.equal(await select(id), false);
  assert.equal(await read(), 'moon-a');

  const addProgress = f.sqlite.prepare(`INSERT INTO cost_anomaly_progress
    (connection_id,metric_id,currency,pending_day,pending_generation,pending_token,pending_at,
     pending_source_record_key,pending_source_revision,pending_reported_cost,pending_billing_account_key)
    VALUES (?,?,'USD','2026-11-04',1,?,'2026-11-05','source','2026-11-05','2.05','payer-a')`);
  addProgress.run('moon-a',metric,'token-a');
  addProgress.run('moon-b',metric,'token-b');
  const consume = f.sqlite.prepare(`UPDATE cost_anomaly_progress SET last_assessed_day=?,last_assessed_generation=1,
    last_assessed_billing_account_key='payer-a' WHERE connection_id=? AND metric_id=?`);
  consume.run('2026-11-03','moon-a',metric);
  consume.run('2026-11-02','moon-b',metric);
  const addIncident = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,
    billing_account_key,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day)
    VALUES (?,?,?,?,?,?,'2026-11-04','{"kind":"spike","expected":"1","observed":"3"}','1',?)`);
  addIncident.run('first','moon-a',metric,'USD','payer-a','2026-11-01','2026-11-01');
  assert.throws(() => addIncident.run('duplicate','moon-b',metric,'USD','payer-a','2026-11-02','2026-11-02'),
    /UNIQUE constraint failed/);
  addIncident.run('currency','moon-a',metric,'CNY','payer-a','2026-11-01','2026-11-01');
  addIncident.run('alternate-payer','moon-a',metric,'USD','payer-b','2026-11-02','2026-11-02');
  addIncident.run('other','moon-b',metric,'USD','payer-c','2026-11-02','2026-11-02');
  f.sqlite.exec(`INSERT INTO notification_channels (kind,revision,encrypted) VALUES ('slack','1',''),('discord','1','');
    INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at,state) VALUES
      ('slack','first','en','UTC',0,'pending'),('discord','first','en','UTC',0,'sent'),('slack','other','en','UTC',0,'pending')`);

  const work = () => f.sqlite.prepare(`SELECT last_assessed_day,last_assessed_generation,last_assessed_billing_account_key,
    pending_day,pending_generation,pending_token,pending_at,pending_source_record_key,pending_source_revision,
    pending_reported_cost,pending_billing_account_key FROM cost_anomaly_progress WHERE connection_id='moon-a'`).get()!;
  assert.equal(await select('moon-a'), true);
  assert.equal(work().pending_token, 'token-a');
  assert.equal(await select('moon-b'), true);
  assert.deepEqual(Object.values(work()), ['2026-11-03',1,null,null,null,null,null,null,null,null,null]);
  assert.equal(f.sqlite.prepare("SELECT pending_token FROM cost_anomaly_progress WHERE connection_id='moon-b'").get()?.pending_token,
    'token-b');
  const outbox = f.sqlite.prepare('SELECT anomaly_incident_id,channel,state FROM notification_outbox ORDER BY id');
  assert.deepEqual(outbox.all().map(row => Object.values(row)), [['first','discord','sent'],['other','slack','pending']]);
  assert.equal(await select(null), true);
  assert.equal(await read(), null);
  assert.equal(outbox.all().length, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM cost_anomaly_incidents').get()?.n, 4);

  assert.equal(await select('moon-a'), true);
  f.sqlite.exec("DELETE FROM connections WHERE id='moon-a'");
  assert.equal(await read(), null);
  const watermark = f.sqlite.prepare('SELECT * FROM moonshot_cost_anomaly_assessed_days');
  assert.deepEqual(watermark.all().map(row => Object.values(row)), [['payer-a','USD','2026-11-03']]);
  assert.equal(await settings.getOpenRouterCostAnomalyConnection(f.db), 'router');
  assert.equal((await settings.getCloudflareDailyBillingSettings(f.db)).enabled, true);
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
