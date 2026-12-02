import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, decryptCredentials } from '../../../packages/core/src/security.ts';
import { formatCalendarDate, formatDateTime, t } from '../../../packages/i18n/src/index.ts';
import { deliverWebhook, validWebhook } from '../../../packages/notifications/src/index.ts';
import { formatAlertValue } from '../src/lib/alert-values.ts';
import { getCostAnomalyNotificationSettings, setCostAnomalyNotifications } from '../src/lib/server/cost-anomaly-notification-settings.ts';
import {
  drainNotificationOutbox, notificationChannels, queueNotificationTest, removeNotificationChannel, saveNotificationChannel
} from '../src/lib/server/notifications.ts';

const slack = 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24);
const discord = 'https://discord.com/api/webhooks/123456789012345678/' + 'y'.repeat(64);

function fixture(provider = 'openai') {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of ['0001_initial.sql', '0002_query_indexes.sql', '0005_notification_channels.sql', '0007_balance_rules.sql',
    '0009_alert_thresholds.sql', '0015_cost_records.sql', '0037_reported_cost_dates.sql',
    '0051_cost_anomaly_incidents.sql', '0052_cost_anomaly_notifications.sql',
    '0055_fixed_contracts.sql', '0056_contract_renewal_notifications.sql', '0058_oci_cost_anomaly_incidents.sql']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + migration, import.meta.url), 'utf8'));
  }
  sqlite.exec("INSERT INTO admin VALUES (1, 'hash', 'https://admin.example', 'ja', 'Asia/Tokyo', 'USD', '2026-01-01')");
  sqlite.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
    VALUES ('c', ?, 'private connection label', 'connected', '2026-01-01', 0)`).run(provider);
  function prepare(query: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      run: async () => ({ meta: statement.run(...args) }),
      first: async () => statement.get(...args) ?? null,
      all: async () => ({ results: statement.all(...args) })
    };
  }
  const env = { DB: { prepare } as unknown as D1Database, DATA_ENCRYPTION_KEY_V1: createToken() };
  const open = (id: string) => sqlite.prepare(`
    INSERT INTO alerts (id, connection_id, kind, created_at) VALUES (?, 'c', 'connection_failed', '2026-11-29T10:00:00Z')
    ON CONFLICT DO NOTHING
  `).run(id);
  const revision = () => sqlite.prepare("SELECT revision FROM notification_channels WHERE kind = 'slack'").get()!.revision as string;
  return { env, sqlite, open, revision };
}

const anomalyAssessment = {kind:'spike',expected:'0.1250000001',observed:'12.0000000009'};

function openAnomaly(sqlite: DatabaseSync, id: string, day: string, openedAt: string, currency = 'USD') {
  sqlite.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,opened_day,opened_at,
    opening_assessment,recovery_threshold,last_anomaly_day) VALUES (?,'c','anthropic.daily_cost',?,?,?,?,?,?)`)
    .run(id,currency,day,openedAt,JSON.stringify(anomalyAssessment),anomalyAssessment.expected,day);
}

function recoverAnomaly(sqlite: DatabaseSync, id: string) {
  sqlite.prepare(`UPDATE cost_anomaly_incidents SET healthy_days = 2, resolved_day = '2026-12-02',
    resolved_at = '2026-12-03T12:00:00.000Z' WHERE id = ?`).run(id);
}

test('webhooks only post to the exact official URL form, do not follow redirects or consume response content', async () => {
  assert.equal(validWebhook('slack', slack), true);
  assert.equal(validWebhook('discord', discord), true);
  for (const target of [slack + '?x=y', slack + '#fragment', slack + '\n', slack.replace('https:', 'http:'),
    slack.replace('.com/', '.com:443/'), slack.replace('.com/', '.com.example/'), slack.replace('hooks.', 'name@hooks.'),
    slack.replace('/services/', '/else/../services/'), slack.replace('hooks.', 'hooks%2e'), discord]) {
    assert.equal(validWebhook('slack', target), false);
    assert.equal(await deliverWebhook('slack', target, 'fixture', () => assert.fail()), 'rejected');
  }
  for (const [kind, endpoint] of [['slack', slack], ['discord', discord]] as const) {
    let cancelled = false;
    assert.equal(await deliverWebhook(kind, endpoint, 'fixture', async (url, init) => {
      assert.equal(String(url), kind === 'slack' ? endpoint : endpoint + '?wait=true');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal instanceof AbortSignal);
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload[kind === 'slack' ? 'text' : 'content'], 'fixture');
      if (kind === 'discord') assert.deepEqual(payload.allowed_mentions, { parse: [] });
      return new Response(new ReadableStream({ cancel: () => { cancelled = true; } }));
    }), 'sent');
    assert.ok(cancelled);
  }
});

test('channel writes protect existing settings, ciphertext and pending deliveries on configuration changes', async () => {
  const { env, sqlite, revision } = fixture();
  try {
    assert.equal(await saveNotificationChannel(env, 'slack', '', discord, true), 'invalid');
    assert.equal(await saveNotificationChannel(env, 'slack', '', slack, false), 'saved');
    const original = revision();
    const encrypted = sqlite.prepare('SELECT encrypted FROM notification_channels').get()!.encrypted as string;
    assert.ok(!encrypted.includes(slack));
    await assert.rejects(decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, 'slack', encrypted));
    assert.equal(await queueNotificationTest(env.DB, 'slack', original), 'conflict');
    assert.equal(await saveNotificationChannel(env, 'slack', original, '', true), 'saved');
    const enabled = revision();
    assert.notEqual(enabled, original);
    assert.equal(await queueNotificationTest(env.DB, 'slack', enabled), 'queued');
    assert.equal(await saveNotificationChannel(env, 'slack', enabled, '', true), 'saved');
    assert.equal(revision(), enabled);
    assert.equal(await saveNotificationChannel(env, 'slack', original, slack, false), 'conflict');
    assert.equal(await removeNotificationChannel(env.DB, 'slack', original), false);
    const summary = (await notificationChannels(env.DB))[0];
    assert.deepEqual(Object.keys(summary).sort(), ['blocked', 'enabled', 'kind', 'latest', 'revision']);
    assert.equal(summary.latest, 'pending');
    assert.equal(await saveNotificationChannel(env, 'slack', enabled, '', false), 'saved');
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()!.n, 0);
    assert.equal(await removeNotificationChannel(env.DB, 'slack', revision()), true);
  } finally { sqlite.close(); }
});

test('newly opened alerts atomically fan out once with the saved language and time zone', async () => {
  const { env, open, sqlite } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    await saveNotificationChannel(env, 'discord', '', discord, false);
    sqlite.exec('BEGIN');
    open('rollback');
    sqlite.exec('ROLLBACK');
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()!.n, 0);
    open('alert');
    open('repeat');
    sqlite.exec("UPDATE admin SET locale = 'en', time_zone = 'America/New_York'");
    const when = Date.parse('2026-11-29T10:00:00Z');
    let sends = 0;
    await drainNotificationOutbox(env, 3, async (url, init) => {
      sends += 1;
      assert.equal(url, slack);
      const body = JSON.parse(String(init?.body)).text;
      assert.ok(body.includes(t('ja', 'alerts.connectionFailed')));
      assert.match(body, /OpenAI/);
      assert.ok(body.includes(formatDateTime('ja', 'Asia/Tokyo', '2026-11-29T10:00:00Z') + ' (Asia/Tokyo)'));
      assert.match(body, /https:\/\/admin.example\/alerts/);
      assert.ok(!body.includes('private connection label'));
      await drainNotificationOutbox(env, 3, () => assert.fail('leased delivery was claimed twice'), () => when);
      return new Response(null, { status: 204 });
    }, () => when);
    assert.equal(sends, 1);
    assert.equal((await notificationChannels(env.DB))[0].latest, 'sent');
    sqlite.exec("UPDATE alerts SET resolved_at = '2026-11-29T11:00:00Z'");
    open('recurrence');
    await drainNotificationOutbox(env, 3, async () => new Response(null, { status: 204 }), () => when + 1);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()!.n, 1);
  } finally { sqlite.close(); }
});

const oci = '64ba2ff2-8bd5-4601-b338-91cc89338833';
const anthropic = '2ca53f52-6ac0-4e05-b6cc-ffe0f4941541';
const missing = '702014a3-3d34-44da-8c2a-4ed5cb23add4';

function ociAnomalySettingsFixture() {
  const testData = fixture('anthropic');
  const insert = testData.sqlite.prepare(`
    INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
    VALUES (?, ?, 'test connection', 'connected', '2026-01-01', 0)
  `);
  insert.run(oci, 'oci');
  insert.run(anthropic, 'anthropic');
  return testData;
}

test('OCI monitoring defaults to none and can be saved independently of notification opt-in', async () => {
  const { env: { DB: db }, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: false, ociConnectionId: null });
  assert.equal(await setCostAnomalyNotifications(db, false, oci), true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: false, ociConnectionId: oci });
  assert.equal(await setCostAnomalyNotifications(db, false, oci), true);
  await setCostAnomalyNotifications(db, true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: true, ociConnectionId: oci });
  assert.equal(await setCostAnomalyNotifications(db, true, null), true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: true, ociConnectionId: null });
});

test('a missing or non-OCI selection leaves both settings intact', async () => {
  const { env: { DB: db }, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  assert.equal(await setCostAnomalyNotifications(db, false, oci), true);
  for (const id of [anthropic, missing]) {
    assert.equal(await setCostAnomalyNotifications(db, true, id), false);
    assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: false, ociConnectionId: oci });
  }
});

test('deleting the monitored connection clears the selection and preserves opt-in', async () => {
  const { env: { DB: db }, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  assert.equal(await setCostAnomalyNotifications(db, true, oci), true);
  sqlite.prepare('DELETE FROM connections WHERE id = ?').run(oci);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: true, ociConnectionId: null });
});

test('anomaly opt-in sends fresh incidents once through both existing channels without using the test slot', async () => {
  const {env,sqlite,revision} = fixture('anthropic');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  assert.equal(await saveNotificationChannel(env,'slack','',slack,true),'saved');
  assert.equal(await saveNotificationChannel(env,'discord','',discord,true),'saved');
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB),{enabled:false,ociConnectionId:null});
  openAnomaly(sqlite,'old','2026-11-28','2026-11-29T10:00:00.000Z');
  await setCostAnomalyNotifications(env.DB,true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB),{enabled:true,ociConnectionId:null});
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get()?.n,0);
  recoverAnomaly(sqlite,'old');

  const openedAt = '2026-11-30T10:00:00.000Z';
  const when = Date.parse(openedAt);
  openAnomaly(sqlite,'incident','2026-11-29',openedAt);
  sqlite.exec("UPDATE cost_anomaly_incidents SET acknowledged_at = opened_at, last_anomaly_day = '2026-11-30' WHERE id = 'incident'");
  assert.deepEqual(sqlite.prepare('SELECT anomaly_incident_id FROM notification_outbox ORDER BY channel').all().map(row=>row.anomaly_incident_id),['incident','incident']);
  assert.ok(sqlite.prepare('SELECT last_test_at FROM notification_channels').all().every(row=>row.last_test_at === null));
  assert.throws(()=>sqlite.exec(`INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at)
    VALUES ('slack','incident','ja','UTC',0)`),/UNIQUE constraint failed/i);
  assert.throws(()=>sqlite.exec(`INSERT INTO notification_outbox (channel,alert_id,anomaly_incident_id,locale,time_zone,due_at)
    VALUES ('slack','alert','incident','ja','UTC',0)`),/CHECK constraint failed/i);
  assert.equal(await queueNotificationTest(env.DB,'slack',revision(),when),'queued');
  sqlite.exec("UPDATE admin SET locale = 'en', time_zone = 'America/New_York'");

  const messages = new Map<string,string[]>();
  await drainNotificationOutbox(env,3,async (url,init)=>{
    const payload = JSON.parse(String(init?.body));
    const endpoint = String(url);
    messages.set(endpoint,[...messages.get(endpoint) ?? [],payload.text ?? payload.content]);
    return new Response(null,{status:204});
  },()=>when);
  const message = messages.get(discord + '?wait=true')?.[0];
  assert.ok(message);
  assert.deepEqual(messages.get(slack),[message,t('ja','notifications.testMessage')]);
  for (const line of [t('ja','anomaly.title'),t('ja','anomaly.spike'),'Anthropic',
    t('ja','anomaly.expected') + ' · ' + formatAlertValue('ja',anomalyAssessment.expected,'USD','money'),
    t('ja','anomaly.observed') + ' · ' + formatAlertValue('ja',anomalyAssessment.observed,'USD','money'),
    formatCalendarDate('ja','2026-11-29') + ' (UTC)',
    'https://admin.example/costs?incident=incident#cost-anomaly-incident']) assert.ok(message.includes(line));
  assert.ok(!message.includes('private connection label'));
  await drainNotificationOutbox(env,3,()=>assert.fail('incident enqueued again'),()=>when);
});

test('anomaly recovery and opt-out cancel only pending anomaly deliveries', async () => {
  const {env,open,sqlite,revision} = fixture('anthropic');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  assert.equal(await saveNotificationChannel(env,'slack','',slack,true),'saved');
  open('existing-alert');
  assert.equal(await queueNotificationTest(env.DB,'slack',revision(),10),'queued');
  await setCostAnomalyNotifications(env.DB,true);
  openAnomaly(sqlite,'recovered','2026-11-28','2026-11-29T10:00:00.000Z');
  openAnomaly(sqlite,'disabled','2026-11-29','2026-11-30T10:00:00.000Z','EUR');
  const pending = () => sqlite.prepare("SELECT anomaly_incident_id FROM notification_outbox WHERE state = 'pending' ORDER BY id")
    .all().map(row=>row.anomaly_incident_id);
  assert.deepEqual(pending(),[null,null,'recovered','disabled']);
  recoverAnomaly(sqlite,'recovered');
  assert.deepEqual(pending(),[null,null,'disabled']);
  await setCostAnomalyNotifications(env.DB,false);
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB),{enabled:false,ociConnectionId:null});
  assert.deepEqual(pending(),[null,null]);
  await setCostAnomalyNotifications(env.DB,true);
  assert.deepEqual(pending(),[null,null]);
});

test('owner tests are rate-limited and transient errors back off to a bounded terminal failure', async () => {
  const { env, sqlite, revision } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 0), 'queued');
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 0), 'rate-limited');
    const messages: string[] = [];
    const send: typeof fetch = async (_url, init) => {
      messages.push(JSON.parse(String(init?.body)).text);
      return new Response(slack, { status: 429 });
    };
    for (const now of [0, 300_000, 1_200_000, 4_800_000]) {
      await drainNotificationOutbox(env, 3, send, () => now);
      await drainNotificationOutbox(env, 3, () => assert.fail('premature retry'), () => now + 1);
    }
    assert.deepEqual(messages, Array(4).fill(t('ja', 'notifications.testMessage')));
    const row = sqlite.prepare('SELECT * FROM notification_outbox').get()!;
    assert.equal(row.state, 'failed');
    assert.equal(row.attempts, 4);
    assert.ok(!JSON.stringify(row).includes(slack));
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 1), 'rate-limited');
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 4_800_001), 'queued');
  } finally { sqlite.close(); }
});

test('expired final leases stop retries and stale rejections leave replacement channels enabled', async () => {
  const { env, sqlite, open, revision } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    open('a');
    sqlite.exec("UPDATE notification_outbox SET attempts = 4, due_at = 1000, lease_token = 'old'");
    await drainNotificationOutbox(env, 3, () => assert.fail(), () => 1000);
    assert.equal((await notificationChannels(env.DB))[0].latest, 'unconfirmed');
    await queueNotificationTest(env.DB, 'slack', revision(), 1001);
    await drainNotificationOutbox(env, 3, async () => {
      await saveNotificationChannel(env, 'slack', revision(), slack.replace(/xxx$/, 'yyy'), true);
      return new Response(null, { status: 404 });
    }, () => 1001);
    assert.equal((await notificationChannels(env.DB))[0].enabled, 1);
    await queueNotificationTest(env.DB, 'slack', revision(), 301_001);
    await drainNotificationOutbox(env, 3, async () => new Response(slack, { status: 403 }), () => 301_001);
    const summary = (await notificationChannels(env.DB))[0];
    assert.equal(summary.blocked, 1);
    assert.equal(summary.enabled, 0);
    assert.equal(await saveNotificationChannel(env, 'slack', revision(), '', true), 'conflict');
    assert.equal(await saveNotificationChannel(env, 'slack', revision(), slack, true), 'saved');
  } finally { sqlite.close(); }
});
