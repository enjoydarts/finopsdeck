import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import * as settings from '../src/lib/server/cost-anomaly-notification-settings.ts';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  sqlite.limits.exprDepth = 100;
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
        bind: (...values: SQLInputValue[]) => ({
          first: async () => statement.get(...values) ?? null,
          all: async () => ({ results: statement.all(...values) })
        })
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

test('OpenRouter group tracking is opt-in for the chosen connection and supports legacy selection', async () => {
  using f = fixture();
  f.sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('router-a','openrouter','OpenRouter A','connected','2026-11-01',0),
    ('router-b','openrouter','OpenRouter B','connected','2026-11-01',0)`);
  const select = (id: string | null, enabled?: boolean) => settings.setOpenRouterCostAnomalyConnection(f.db, id, enabled);
  const read = () => settings.getOpenRouterCostAnomalySettings(f.db);
  assert.deepEqual(await read(), { connectionId: null, groupEnabled: false });
  assert.equal(await select('router-a'), true);
  assert.deepEqual(await read(), { connectionId: 'router-a', groupEnabled: false });
  assert.equal(await select('router-a', true), true);
  assert.equal(await select('router-a'), true);
  assert.equal(await select('oci', true), false);
  assert.deepEqual(await read(), { connectionId: 'router-a', groupEnabled: true });
  assert.equal(await select('router-a', false), true);
  assert.deepEqual(await read(), { connectionId: 'router-a', groupEnabled: false });
  assert.equal(await select('router-a', true), true);
  assert.equal(await select('router-b'), true);
  assert.deepEqual(await read(), { connectionId: 'router-b', groupEnabled: false });
  assert.equal(await select('router-a', true), true);
  assert.equal(await select(null, true), true);
  assert.deepEqual(await read(), { connectionId: null, groupEnabled: false });
  assert.equal(await settings.getOpenRouterCostAnomalyConnection(f.db), null);

  assert.equal(await select('router-a', true), true);
  // Simulate an older Worker switching the account without the group setting.
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET openrouter_connection_id='router-b' WHERE id=1");
  assert.deepEqual(await read(), { connectionId: 'router-b', groupEnabled: false });
  assert.equal(await select('router-b'), true);
  assert.deepEqual(await read(), { connectionId: 'router-b', groupEnabled: false });
  assert.equal(await select('router-b', true), true);
  assert.deepEqual(await read(), { connectionId: 'router-b', groupEnabled: true });
  f.sqlite.exec("DELETE FROM connections WHERE id='router-b'");
  assert.deepEqual(await read(), { connectionId: null, groupEnabled: false });
  assert.equal(f.sqlite.prepare('SELECT openrouter_group_connection_id FROM cost_anomaly_notification_settings WHERE id=1')
    .get()?.openrouter_group_connection_id, null);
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

test('GitHub monitoring offers and saves only one verified personal or App organization scope', async () => {
  using f = fixture();
  f.sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('app','github','App organization','connected','2026-11-01',0),
    ('app-empty','github','App without usage','connected','2026-11-01',0),
    ('future','github','Future evidence','connected','2026-11-01',0),
    ('mixed','github','Mixed','connected','2026-11-01',0),
    ('pat','github','PAT organization','connected','2026-11-01',0),
    ('personal','github','Personal','connected','2026-11-01',0),
    ('paused','github','Paused','paused','2026-11-01',0),
    ('unverified','github','Unverified','connected','2026-11-01',0)`);
  const from = '2026-11-01T00:00:00.000Z';
  const to = '2026-11-02T00:00:00.000Z';
  const metric = 'github.daily_metered_cost';
  const receipt = f.sqlite.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,
    source_type,source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,
    metric_id,grain,scope,completeness,observed_at,resource_id)
    VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account',?,?,?)`);
  const personal = await accountKey('github','user/7');
  const organization = await accountKey('github','7');
  const add = (id: string, resource: string, source: string, payer: string | null, at = to) => receipt.run(id,
    JSON.stringify([metric,resource,'USD',from,to]),'github/1',source,payer,from,to,'0',metric,'complete',at,null);
  for (const id of ['personal','mixed','oci']) add(id,'user/7',githubPersonalSummaryUrl,personal);
  for (const id of ['app','mixed','paused']) add(id,'organization-id/7',githubOrganizationSummaryUrl,organization);
  add('pat','organization/example',githubOrganizationSummaryUrl,null);
  add('future','organization-id/7',githubOrganizationSummaryUrl,organization,'2026-11-02T00:00:00.001Z');
  receipt.run('app-empty',JSON.stringify(['github/organization-absence',organization,from]),'github/organization-absence',
    githubOrganizationSummaryUrl,organization,from,to,null,metric,'unknown',to,'organization-id/7');
  const read = () => settings.getGitHubCostAnomalySettings(f.db,to);
  const select = (id: string | null, productEnabled?: boolean) =>
    settings.setGitHubCostAnomalyConnection(f.db,id,to,productEnabled);
  const active = [
    { id:'app', label:'App organization', status:'connected' },
    { id:'app-empty', label:'App without usage', status:'connected' },
    { id:'personal', label:'Personal', status:'connected' }
  ];
  assert.deepEqual(await read(),{ connectionId:null, productEnabled:false, choices:active });
  assert.equal(await select('personal'),true);
  assert.equal((await read()).productEnabled,false);
  assert.equal(await select('personal',true),true);
  assert.equal(await select('personal'),true);
  assert.equal((await read()).productEnabled,true);
  assert.equal(await select('app-empty'),true);
  assert.equal((await read()).productEnabled,false);
  assert.equal(await select('app'),true);
  assert.deepEqual(await read(),{ connectionId:'app', productEnabled:false, choices:active });
  assert.equal(await select('app',true),true);
  assert.equal(await select('app',false),true);
  assert.equal((await read()).productEnabled,false);
  assert.equal(await select('app',true),true);
  for (const id of ['missing','oci','pat','mixed','unverified','future','paused']) {
    assert.equal(await select(id,true),false,id);
    assert.deepEqual(await read(),{ connectionId:'app', productEnabled:true, choices:active });
  }
  f.sqlite.exec("UPDATE connections SET status='paused' WHERE id='app'");
  assert.deepEqual((await read()).choices,[{ ...active[0], status:'paused' }, ...active.slice(1)]);
  assert.equal(await select('app'),false);
  assert.equal((await read()).connectionId,'app');
  assert.equal(await select(null,true),true);
  assert.deepEqual(await read(),{ connectionId:null, productEnabled:false, choices:active.slice(1) });
  assert.equal(await select('personal',true),true);
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='app-empty'");
  assert.equal((await read()).productEnabled,false,'old Worker code cannot implicitly opt in a new selection');
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='personal'");
  assert.equal((await read()).productEnabled,false,'returning to a former selection does not restore consent');
  assert.equal(await select('app-empty',true),true);
  f.sqlite.exec("DELETE FROM connections WHERE id='app-empty'");
  assert.equal((await read()).productEnabled,false);
  assert.equal(f.sqlite.prepare('SELECT github_product_connection_id AS id FROM cost_anomaly_notification_settings')
    .get()?.id,null);
});

test('switching GitHub monitors preserves history while resetting queued work and recovery continuity', async () => {
  using f = fixture();
  f.sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('github-a','github','Primary','connected','2026-11-01',0),
    ('github-b','github','Peer','connected','2026-11-01',0);
    UPDATE cost_anomaly_notification_settings SET github_connection_id='github-a'`);
  const metric = 'github.daily_metered_cost';
  const addProgress = f.sqlite.prepare(`INSERT INTO cost_anomaly_progress
    (connection_id,metric_id,currency,pending_day,pending_generation,pending_token,pending_at,
      pending_source_record_key,pending_source_revision,pending_reported_cost,pending_billing_account_key)
    VALUES (?,?,?,'2026-11-04',1,?,'2026-11-05','source','2026-11-05','2.05','payer-a')`);
  addProgress.run('github-a',metric,'USD','primary');
  addProgress.run('github-b',metric,'USD','peer');
  addProgress.run('github-a',metric,'CNY','wrong-currency');
  const consume = f.sqlite.prepare(`UPDATE cost_anomaly_progress SET last_assessed_day=?,last_assessed_generation=1,
    last_assessed_billing_account_key=? WHERE connection_id=? AND metric_id=? AND currency=?`);
  consume.run('2026-11-03','payer-a','github-a',metric,'USD');
  consume.run('2026-11-02','payer-a','github-b',metric,'USD');
  consume.run('2026-11-03','wrong-currency','github-a',metric,'CNY');
  const addIncident = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,
    billing_account_key,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,acknowledged_at,healthy_days)
    VALUES (?,?,?,'USD',?,?,'2026-11-04','{"kind":"spike","expected":"1","observed":"3"}','1',?,'2026-11-05',1)`);
  addIncident.run('first','github-a',metric,'payer-a','2026-11-01','2026-11-01');
  assert.throws(() => addIncident.run('duplicate','github-b',metric,'payer-a','2026-11-02','2026-11-02'),/UNIQUE constraint failed/);
  addIncident.run('new-payer','github-a',metric,'payer-b','2026-11-02','2026-11-02');
  addIncident.run('other','oci','oci.daily_cost','payer-a','2026-11-02','2026-11-02');
  f.sqlite.exec(`INSERT INTO notification_channels (kind,revision,encrypted) VALUES ('slack','1',''),('discord','1','');
    INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at,state) VALUES
      ('slack','first','en','UTC',0,'pending'),('discord','first','en','UTC',0,'sent'),
      ('slack','other','en','UTC',0,'pending')`);
  const pending = f.sqlite.prepare(`SELECT last_assessed_day,last_assessed_generation,last_assessed_billing_account_key,
    pending_day,pending_generation,pending_token,pending_at,pending_source_record_key,pending_source_revision,pending_reported_cost,
    pending_billing_account_key FROM cost_anomaly_progress WHERE currency='USD' ORDER BY connection_id`);
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='github-a'");
  assert.deepEqual(pending.all().map(row => row.pending_token),['primary','peer']);
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='github-b'");
  assert.deepEqual(pending.all().map(row => Object.values(row)),[
    ['2026-11-03',1,null,null,null,null,null,null,null,null,null],
    ['2026-11-02',1,null,null,null,null,null,null,null,null,null]
  ]);
  const watermark = f.sqlite.prepare('SELECT * FROM github_personal_cost_anomaly_assessed_days');
  assert.deepEqual(watermark.all().map(row => Object.values(row)),[['payer-a','2026-11-03']]);
  assert.deepEqual(f.sqlite.prepare('SELECT anomaly_incident_id,channel,state FROM notification_outbox ORDER BY id')
    .all().map(row => Object.values(row)),[['first','discord','sent'],['other','slack','pending']]);
  assert.equal(f.sqlite.prepare("SELECT acknowledged_at FROM cost_anomaly_incidents WHERE id='first'").get()?.acknowledged_at,'2026-11-05');
  f.sqlite.exec("DELETE FROM connections WHERE id='github-b'");
  assert.equal((await settings.getGitHubCostAnomalySettings(f.db)).connectionId,null);
  assert.deepEqual(watermark.all().map(row => Object.values(row)),[['payer-a','2026-11-03']]);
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

test('Kimi product consent belongs to a saved organization connection and clears only its pending product deliveries', async () => {
  using f = fixture();
  const payer = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const metric = 'moonshot.daily_billed_fee';
  const product = 'product/Kimi/API/Input';
  const select = (id:string|null,enabled?:boolean) => settings.setMoonshotCostAnomalyConnection(f.db,id,enabled);
  const read = () => settings.getMoonshotCostAnomalySettings(f.db);
  f.sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('moon-a','moonshot','A','connected','2026-12-01',0),('moon-b','moonshot','B','connected','2026-12-01',0);
    INSERT INTO admin VALUES (1,'hash','https://fixture.example','en','UTC','USD','2026-12-01');
    INSERT INTO notification_channels (kind,revision,encrypted,enabled) VALUES ('slack','1','',1),('discord','1','',1);
    UPDATE cost_anomaly_notification_settings SET enabled=1;`);
  assert.equal(await select('moon-a'),true);
  assert.equal((await read()).productEnabled,false);
  assert.equal(await select('moon-a',true),false);
  const identity = f.sqlite.prepare('INSERT INTO moonshot_forecast_payers VALUES (?,?,?,?)');
  identity.run('moon-a',payer,'USD','2026-12-01T00:00:00.000Z');
  identity.run('moon-b',other,'USD','2026-12-01T00:00:00.000Z');
  assert.equal(await select('moon-a',true),true);
  assert.equal(await select('moon-a'),true);
  assert.equal((await read()).productEnabled,true);
  const add = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,billing_account_key,opened_day,opened_at,opening_assessment,recovery_threshold,
      last_anomaly_day,moonshot_product_id,moonshot_product_label,moonshot_product_last_day,
      moonshot_product_last_receipt_at,moonshot_product_last_connection_id,moonshot_product_generation)
    VALUES (?,? ,?,'USD',?,'2026-12-01','2026-12-02T00:00:00.000Z',
      '{"kind":"spike","expected":"1","observed":"4"}','1','2026-12-01',?,'Kimi · API · Input',
      '2026-12-01','2026-12-02T00:00:00.000Z',?,0)`);
  const storedMetric = [metric,payer,product].join('/');
  add.run('current','moon-a',storedMetric,payer,product,'moon-a');
  assert.throws(() => add.run('duplicate','moon-b',storedMetric,payer,product,'moon-b'), /UNIQUE/);
  assert.throws(() => add.run('malformed','moon-b',[metric,other,product].join('/'),payer,product,'moon-b'), /CHECK/);
  assert.throws(() => f.sqlite.exec("UPDATE cost_anomaly_incidents SET moonshot_product_label='changed'"), /immutable/);
  add.run('other','moon-b',[metric,other,product].join('/'),other,product,'moon-b');
  assert.equal(f.sqlite.prepare('SELECT count(*) n FROM notification_outbox').get()?.n,0,
    'the lifecycle selects the product notification after all same-day openings');
  assert.deepEqual(Object.values(f.sqlite.prepare(`SELECT metric_id,scope_kind,resource_id,resource_label
    FROM account_cost_anomaly_incident_items WHERE id='current'`).get()!),[metric,'service',product,'Kimi · API · Input']);
  f.sqlite.exec(`INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at,state) VALUES
    ('slack','current','en','UTC',0,'pending'),('discord','current','en','UTC',0,'sent'),('slack','other','en','UTC',0,'pending')`);
  assert.equal(await select('moon-b',true),false);
  assert.equal((await read()).productEnabled,true);
  assert.equal(await select('moon-b'),true);
  assert.equal((await read()).productEnabled,false);
  assert.deepEqual(f.sqlite.prepare('SELECT anomaly_incident_id,state FROM notification_outbox ORDER BY id').all()
    .map(row => Object.values(row)),[['current','sent'],['other','pending']]);
  assert.equal(await select('moon-b',true),true);
  f.sqlite.exec(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,billing_account_key,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day)
    VALUES ('account','moon-b','moonshot.daily_billed_fee','USD','another','2026-12-03','2026-12-04T01:00:00.000Z',
      '{"kind":"spike","expected":"1","observed":"4"}','1','2026-12-03')`);
  assert.equal(await select('moon-b',false),true);
  assert.deepEqual(f.sqlite.prepare("SELECT state FROM notification_outbox WHERE anomaly_incident_id='account'").all()
    .map(row=>row.state),['pending','pending'],'opting out of products preserves both organization deliveries');
  assert.equal(await select('moon-b',true),true);
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET moonshot_connection_id='moon-a'");
  assert.equal((await read()).productEnabled,false);
  f.sqlite.exec("UPDATE connections SET status='paused' WHERE id='moon-a'");
  assert.equal(await select('moon-a',true),false);
});
