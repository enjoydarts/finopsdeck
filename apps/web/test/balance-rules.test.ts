import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { formatNumber, t } from '../../../packages/i18n/src/index.ts';
import { moonshotDailyPeriod } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { loadAlertHistory } from '../src/lib/server/alert-history.ts';
import { balanceAlertWrites, balanceRuleSettings, parseBalanceTarget, removeBalanceRule, saveBalanceRule } from '../src/lib/server/balance-rules.ts';
import { runCollection } from '../src/lib/server/collector.ts';
import { countMetrics, queryMetrics } from '../src/lib/server/data.ts';
import { moonshotBillingWrites } from '../src/lib/server/moonshot-wallet-receipts.ts';
import { drainNotificationOutbox, saveNotificationChannel } from '../src/lib/server/notifications.ts';

const target = { resourceId: 'account', metricId: 'digitalocean.account_balance', currency: 'USD' };
const start = Date.parse('2026-11-29T10:00:00.000Z');

async function fixture({ beforeWalletAlertEpochs = false } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    if (beforeWalletAlertEpochs && migration === walletAlertEpochMigration) break;
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      run: () => ({ meta: stmt.run(...args) }),
      first: (column?: string) => {
        const row = stmt.get(...args);
        return (column === undefined ? row : row?.[column]) ?? null;
      },
      all: () => ({ results: stmt.all(...args) })
    };
  }
  const db = {
    prepare,
    batch(stmts: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = stmts.map((stmt) => stmt.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
  const key = createToken();
  sqlite.exec(`
    INSERT INTO admin VALUES(1,'hash','https://admin.example','de','UTC','USD','2026-01-01');
    INSERT INTO connections(id, provider_id, label, status, created_at, due_at)
      VALUES ('c','digitalocean','Private account','connected','2026-01-01',0);
    INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES ('c','account','digitalocean.account_balance','balance','100','money','USD','api','actual','account','complete','2026-01-01');
  `);
  sqlite.prepare('INSERT INTO credentials VALUES (?,?)').run('c', await encryptCredentials(key, 'c', { apiKey: 'fixture' }));
  const env = { DB: db, DATA_ENCRYPTION_KEY_V1: key } as Env;
  const count = (table: string) => sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get()!.n;
  const rule = () => sqlite.prepare('SELECT revision, active_alert_id AS active FROM balance_rules').get();
  let time = start;
  async function collect(amount: string | null, hook?: () => Promise<void>) {
    time += 1_000;
    const job = { connectionId: 'c', generation: 0, leaseToken: crypto.randomUUID(), observedAt: new Date(time).toISOString() };
    sqlite.prepare('UPDATE connections SET lease_token=?, lease_until=?, processing_until=NULL').run(job.leaseToken, Date.now() + 60_000);
    const fetcher = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/invoices')) return Response.json({invoices:[],meta:{total:0}});
      if (path.endsWith('/billing_history')) return Response.json({billing_history:[],meta:{total:0}});
      if (path.endsWith('/prepayment_config')) return Response.json({status:{eligible:false}});
      await hook?.();
      return Response.json(amount === null ? { month_to_date_usage: '7' } : { account_balance: amount });
    };
    try { await runCollection(env, job, () => job.observedAt); } finally { globalThis.fetch = fetcher; }
  }
  return { sqlite, env, db, count, rule, collect };
}

test('an exact alert link retrieves an older event beyond the recent alert history',async () => {
  const {sqlite,db} = await fixture();
  try {
    const linked = '10000000-0000-4000-8000-000000000001';
    const insert = sqlite.prepare(`INSERT INTO alerts(id,connection_id,kind,created_at,resolved_at)
      VALUES (?,'c','connection_failed',?,'2026-12-04T00:00:00.000Z')`);
    insert.run(linked,'2026-11-29T00:00:00.000Z');
    for (let i=0; i<101; i++) insert.run('recent-' + i,'2026-12-02T00:00:00.000Z');
    const recent = await loadAlertHistory(db);
    assert.equal(recent.length,100);
    assert.ok(!recent.some(event=>event.id===linked));
    const results = await loadAlertHistory(db,linked);
    assert.equal(results.length,101);
    assert.equal(results[0]?.id,linked);
    assert.deepEqual(results.slice(1).map(event=>event.id),recent.map(event=>event.id));
  } finally { sqlite.close(); }
});

test('only a real, currently observed balance and ISO currency can enable a rule', async () => {
  const { sqlite, db, rule, collect } = await fixture();
  try {
    assert.equal(parseBalanceTarget('{"target":1}'), null);
    assert.equal(parseBalanceTarget('["account","m","ZZZ"]'), null);
    for (const amount of ['1e2', '1,2', '-1', 'NaN', '', '1\n']) {
      assert.equal(await saveBalanceRule(db, 'c', '', target, amount, true), 'invalid');
    }
    for (const [column, value, original] of [['source', 'fixture', 'api'], ['kind', 'cost', 'balance'], ['quality', 'manual', 'actual']]) {
      sqlite.prepare('UPDATE metric_current SET ' + column + '=?').run(value);
      assert.equal(await saveBalanceRule(db, 'c', '', target, '0', true), 'changed');
      sqlite.prepare('UPDATE metric_current SET ' + column + '=?').run(original);
    }
    sqlite.exec("UPDATE connections SET provider_id='fixture'");
    assert.deepEqual(await balanceRuleSettings(db), []);
    assert.equal(await saveBalanceRule(db, 'c', '', target, '0', true), 'changed');
    sqlite.exec("UPDATE connections SET provider_id='digitalocean'");
    assert.equal(await saveBalanceRule(db, 'c', '', { ...target, currency: 'EUR' }, '0', true), 'changed');
    assert.equal(await saveBalanceRule(db, 'c', '', target, '000.000', false), 'saved');
    assert.equal(await saveBalanceRule(db, 'c', '', target, '3', false), 'changed');
    assert.equal((await balanceRuleSettings(db))[0].rule!.threshold, '0');
    await collect('0');
    assert.ok(rule()!.active);
    await collect('0.000001');
    assert.equal(rule()!.active, null);
    assert.equal(await removeBalanceRule(db, 'c', 'obsolete'), false);
    assert.equal(await removeBalanceRule(db, 'c', String(rule()!.revision)), true);
  } finally { sqlite.close(); }
});

test('the collector opens one episode, preserves it across missing data and manual dismissal, then rearms above 105%', async () => {
  const { sqlite, db, env, collect, count, rule } = await fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24), true);
    await saveBalanceRule(db, 'c', '', target, '100', false);
    await collect('100');
    assert.equal(count('balance_alert_details'), 1);
    assert.equal(count('notification_outbox'), 0);
    const active = rule()!.active;
    await collect('99');
    await collect(null);
    assert.equal(rule()!.active, active);
    assert.equal((await balanceRuleSettings(db))[0].targets.length, 0);
    sqlite.exec("UPDATE alerts SET resolved_at = '2026-11-29T10:00:04.000Z'");
    await collect('50');
    await collect('105.000');
    assert.equal(count('alerts'), 1);
    assert.equal(rule()!.active, active);
    await collect('105.000000000000000001');
    assert.equal(rule()!.active, null);
    await collect('-0.000000000000001');
    assert.equal(count('alerts'), 2);
  } finally { sqlite.close(); }
});

test('exact high-precision boundaries, channel consent, localized delivery and rule edits preserve event context', async () => {
  const { sqlite, env, db, collect, rule, count } = await fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24), true);
    const threshold = '9007199254740993.012345678901234567';
    await saveBalanceRule(db, 'c', '', target, threshold, true);
    await collect('9007199254740993.012345678901234568');
    assert.equal(count('alerts'), 0);
    await collect(threshold);
    assert.equal(count('notification_outbox'), 1);
    const first = rule()!.active;
    const revision = String(rule()!.revision);
    assert.equal(await saveBalanceRule(db, 'c', revision, target, threshold, true), 'saved');
    assert.equal(rule()!.revision, revision);
    assert.equal(rule()!.active, first);
    let message = '';
    await drainNotificationOutbox(env, 3, async (_url, init) => {
      message = JSON.parse(String(init!.body)).text;
      return new Response(null, { status: 204 });
    }, () => start + 20_000);
    const [history] = await loadAlertHistory(db);
    assert.equal(history.reading?.amount, threshold);
    assert.equal(history.reading?.threshold, threshold);
    assert.equal(history.reading?.periodEnd, null);
    assert.deepEqual(history.deliveries.map(({ channel, state }) => [channel, state]), [['slack', 'sent']]);
    assert.ok(message.includes(t('de', 'alerts.lowBalance')));
    assert.ok(message.includes(formatNumber('de', threshold, { style: 'currency', currency: 'USD', maximumFractionDigits: 18 })));
    assert.ok(message.includes(t('de', 'balanceRules.threshold')));
    assert.ok(!message.includes('Private account'));
    assert.equal(await saveBalanceRule(db, 'c', revision, target, '100', true), 'saved');
    assert.ok(sqlite.prepare('SELECT resolved_at FROM alerts WHERE id=?').get(first)!.resolved_at);
    await collect('99');
    assert.equal(count('notification_outbox'), 2);
    assert.equal(await removeBalanceRule(db, 'c', String(rule()!.revision)), true);
    assert.equal(count('notification_outbox'), 1);
    assert.equal(count('balance_alert_details'), 2);
    assert.equal(sqlite.prepare('SELECT threshold FROM balance_alert_details WHERE alert_id=?').get(first)!.threshold, threshold);
  } finally { sqlite.close(); }
});

test('a changed lease or rule revision cannot alter an episode; failed batches roll back all writes', async () => {
  const { sqlite, env, db, collect, rule, count } = await fixture();
  try {
    await saveBalanceRule(db, 'c', '', target, '100', true);
    await saveNotificationChannel(env, 'slack', '', 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24), true);
    await collect('10', async () => { sqlite.exec("UPDATE connections SET generation = 1, lease_token='newer'"); });
    assert.equal(count('alerts'), 0);
    sqlite.exec("UPDATE connections SET generation=0, lease_token='token'");
    const observedAt = new Date(start).toISOString();
    sqlite.prepare('UPDATE metric_current SET value=?, observed_at=?').run('10', observedAt);
    const job = { connectionId: 'c', generation: 0, leaseToken: 'token', observedAt };
    const point = { ...target, observedAt, unit: 'money', value: '10', kind: 'balance', source: 'api', quality: 'actual', coverage: 'account', completeness: 'complete' } as const;
    const oldWrites = await balanceAlertWrites(db, job, [point]);
    await saveBalanceRule(db, 'c', String(rule()!.revision), target, '20', true);
    await db.batch(oldWrites);
    assert.equal(count('alerts'), 0);
    sqlite.exec("CREATE TRIGGER simulate_failure BEFORE UPDATE OF last_collected_at ON connections BEGIN SELECT RAISE(ABORT,'test_rollback'); END");
    await assert.rejects(collect('9'), /test_rollback/);
    assert.equal(count('alerts'), 0);
    assert.equal(count('observations'), 0);
    assert.equal(count('balance_alert_details'), 0);
    assert.equal(count('notification_outbox'), 0);
  } finally { sqlite.close(); }
});


test('current Kimi balance reads and rule saves require a wallet for the confirmed payer while history stays readable', async () => {
  const { sqlite, db } = await fixture();
  try {
    const connectionId = 'kimi';
    const metricId = 'moonshot.admin_available_balance';
    const wallet = { resourceId: 'account', metricId, currency: 'USD' };
    const firstPayer = 'a'.repeat(64);
    const replacementPayer = 'b'.repeat(64);
    const originalAt = '2026-12-02T10:00:00.000Z';
    const replacementAt = '2026-12-02T11:00:00.000Z';
    const refreshedAt = '2026-12-02T12:00:00.000Z';
    sqlite.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'moonshot','Kimi','connected',?,0)`).run(connectionId, originalAt);
    const writePayer = sqlite.prepare(`INSERT INTO moonshot_forecast_payers VALUES (?,?,'USD',?)
      ON CONFLICT(connection_id) DO UPDATE SET billing_account_key=excluded.billing_account_key, observed_at=excluded.observed_at`);
    const writeWallet = sqlite.prepare(`INSERT INTO moonshot_wallet_receipts VALUES (?,0,?,'USD',?,'2026-12-01')
      ON CONFLICT(connection_id) DO UPDATE SET billing_account_key=excluded.billing_account_key, observed_at=excluded.observed_at`);
    function reading(table: 'observations' | 'metric_current', metricId: string, value: string, observedAt: string) {
      sqlite.prepare(`INSERT OR REPLACE INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,currency,
        source,quality,coverage,completeness,observed_at) VALUES (?,'account',?,'balance',?,'money','USD',
        'api','actual','account','complete',?)`).run(connectionId, metricId, value, observedAt);
    }
    reading('metric_current', metricId, '7.00007', originalAt);
    reading('observations', metricId, '7.00007', originalAt);
    reading('metric_current', 'moonshot.available_balance', '3', originalAt);
    writePayer.run(connectionId, firstPayer, originalAt);
    writeWallet.run(connectionId, firstPayer, originalAt);

    assert.equal(await saveBalanceRule(db, connectionId, '', wallet, '5', false), 'saved');
    const settings = async () => (await balanceRuleSettings(db)).find(group => group.connectionId === connectionId)!;
    const revision = (await settings()).rule!.revision;
    writePayer.run(connectionId, replacementPayer, replacementAt);

    assert.equal(await countMetrics(db, { connectionId, metricId }), 0);
    assert.deepEqual(await queryMetrics(db, { connectionId, metricId, limit: 10 }), []);
    assert.deepEqual((await queryMetrics(db, { connectionId, kinds: ['balance'], limit: 10 })).map(row => row.value), ['3']);
    assert.deepEqual((await settings()).targets.map(row => row.metricId), ['moonshot.available_balance']);
    assert.equal(await saveBalanceRule(db, connectionId, revision, wallet, '6', false), 'changed');
    const history = { connectionId, metricId, history: true, limit: 10 };
    assert.deepEqual((await queryMetrics(db, history)).map(row => row.value), ['7.00007']);
    assert.deepEqual((await queryMetrics(db, { ...history, includeSupersededEvidence: true })).map(row => row.value), ['7.00007']);

    writeWallet.run(connectionId, replacementPayer, refreshedAt);
    reading('metric_current', metricId, '0', refreshedAt);
    assert.deepEqual((await queryMetrics(db, { connectionId, metricId, limit: 10 })).map(row => row.value), ['0']);
    assert.equal(await saveBalanceRule(db, connectionId, revision, wallet, '6', false), 'saved');
  } finally {
    sqlite.close();
  }
});


test('a newly measured Kimi balance can trigger an alert only after its payer receipt commits', async () => {
  const { sqlite, db } = await fixture();
  try {
    const connectionId = 'kimi';
    const payer = 'b'.repeat(64);
    const observedAt = '2026-12-02T11:00:00.000Z';
    const job = { connectionId, observedAt, generation: 0, leaseToken: 'lease' };
    const point = {
      resourceId: 'account', metricId: 'moonshot.admin_available_balance', kind: 'balance',
      value: '2', unit: 'money', currency: 'USD', source: 'api', quality: 'actual',
      coverage: 'account', completeness: 'complete', observedAt
    } as const;
    sqlite.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
      VALUES (?,'moonshot','Kimi','connected',?,0,?)`).run(connectionId, observedAt, job.leaseToken);
    sqlite.prepare("INSERT INTO moonshot_forecast_payers VALUES (?,?,'USD',?)").run(connectionId, payer, observedAt);
    sqlite.prepare(`INSERT INTO balance_rules (connection_id,resource_id,metric_id,currency,threshold,notify,revision)
      VALUES (?,'account',?,'USD','5',0,'initial')`).run(connectionId, point.metricId);
    sqlite.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,
      source,quality,coverage,completeness,observed_at) VALUES (?,'account',?,'balance','2','money','USD',
      'api','actual','account','complete',?)`).run(connectionId, point.metricId, observedAt);

    const alertCount = () => sqlite.prepare("SELECT count(*) AS count FROM alerts WHERE kind = 'low_balance'").get()!.count;
    const writes = await balanceAlertWrites(db, job, [point]);
    await db.batch(writes);
    assert.equal(alertCount(), 0);

    const receipt = db.prepare("INSERT INTO moonshot_wallet_receipts VALUES (?,0,?,'USD',?,'2026-12-01')")
      .bind(connectionId, payer, observedAt);
    await db.batch([receipt, ...writes]);
    assert.equal(alertCount(), 1);
  } finally {
    sqlite.close();
  }
});

const walletAlertEpochMigration = '0155_moonshot_wallet_alert_epochs.sql';
const initialAt = '2026-12-02T10:00:00.000Z';
const openedAt = '2026-12-02T11:00:00.000Z';
const unchangedAt = '2026-12-02T12:00:00.000Z';
const switchedAt = '2026-12-02T13:00:00.000Z';
const recoveredAt = '2026-12-02T14:00:00.000Z';
const originalAccount = 'global/old-wallet';
const replacementAccount = 'global/new-wallet';

async function kimiAlertFixture(options?: Parameters<typeof fixture>[0]) {
  const { sqlite, db, env } = await fixture(options);
  const connectionId = 'kimi';
  const wallet = { resourceId: 'account', metricId: 'moonshot.admin_available_balance', currency: 'USD' };
  sqlite.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'moonshot','Kimi','connected',?,0)`).run(connectionId, initialAt);
  await saveNotificationChannel(env, 'slack', '', 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24), true);

  function balancePoint(observedAt: string, currency: 'USD' | 'CNY', value: string): ProviderObservation {
    return { ...wallet, currency, observedAt, value, kind: 'balance', unit: 'money',
      source: 'api', quality: 'actual', coverage: 'account', completeness: 'complete' };
  }

  function metricWrite(point: ProviderObservation) {
    return db.prepare(`INSERT OR REPLACE INTO metric_current(
      connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account',?,'balance',?,'money',?,'api','actual','account','complete',?)`)
      .bind(connectionId, point.metricId, point.value, point.currency, point.observedAt);
  }

  function claim(observedAt: string) {
    const job = { connectionId, observedAt, generation: 0, leaseToken: crypto.randomUUID() };
    sqlite.prepare('UPDATE connections SET lease_token=? WHERE id=?').run(job.leaseToken, connectionId);
    return job;
  }

  async function collect(observedAt: string, billingAccountId: string, currency: 'USD' | 'CNY', value?: string) {
    const job = claim(observedAt);
    const observations = value === undefined ? [] : [balancePoint(observedAt, currency, value)];
    const page: CollectionPage = {
      observations,
      moonshotBillingEvidence: { billingAccountId, currency, reportedDate: moonshotDailyPeriod(observedAt).reportedDate },
      sources: [
        { id: 'moonshot-admin-organization', status: 'available' },
        { id: 'moonshot-admin-account', status: value === undefined ? 'unavailable' : 'available' },
        { id: 'moonshot-admin-daily-bills', status: 'unavailable' }
      ]
    };
    await db.batch([
      ...observations.map(metricWrite),
      ...await moonshotBillingWrites(db, job, page, [], observedAt, observedAt),
      ...await balanceAlertWrites(db, job, observations),
      db.prepare(`UPDATE connections SET last_collected_at=MAX(COALESCE(last_collected_at,''),?),
        lease_token=NULL WHERE id=?`).bind(observedAt, connectionId)
    ]);
  }

  const lowAlerts = () => sqlite.prepare(`SELECT a.id,a.created_at AS createdAt,a.resolved_at AS resolvedAt,d.amount,d.currency
    FROM alerts a JOIN balance_alert_details d ON d.alert_id=a.id
    WHERE a.connection_id=? AND a.kind='low_balance' ORDER BY a.created_at`).all(connectionId);
  const storedRule = () => ({ ...sqlite.prepare(`SELECT currency,threshold,notify,active_alert_id AS active
    FROM balance_rules WHERE connection_id=?`).get(connectionId) });
  const pending = () => sqlite.prepare(`SELECT o.alert_id AS id FROM notification_outbox o JOIN alerts a ON a.id=o.alert_id
    WHERE a.connection_id=? AND o.state='pending' ORDER BY a.created_at`).all(connectionId).map(row => row.id);
  const payer = () => ({ ...sqlite.prepare(`SELECT billing_account_key AS account,currency,observed_at AS observedAt
    FROM moonshot_forecast_payers WHERE connection_id=?`).get(connectionId) });

  async function setRule() {
    assert.equal(await saveBalanceRule(db, connectionId, '', wallet, '5', true), 'saved');
  }

  async function openAlert() {
    await collect(initialAt, originalAccount, 'USD', '9');
    await setRule();
    await collect(openedAt, originalAccount, 'USD', '2');
    const [original] = lowAlerts();
    assert.ok(original);
    assert.equal(storedRule().active, original.id);
    assert.deepEqual(pending(), [original.id]);
    return original;
  }

  async function openLegacyAlert() {
    await metricWrite(balancePoint(initialAt, 'USD', '9')).run();
    await setRule();
    const job = claim(openedAt);
    const point = balancePoint(openedAt, 'USD', '2');
    const receipt = db.prepare("INSERT INTO moonshot_wallet_receipts VALUES (?,0,?,'USD',?,'2026-12-01')")
      .bind(connectionId, await accountKey('moonshot', originalAccount), openedAt);
    await db.batch([metricWrite(point), receipt, ...await balanceAlertWrites(db, job, [point])]);
    const [original] = lowAlerts();
    assert.ok(original);
    assert.equal(storedRule().active, original.id);
    return original;
  }

  return { sqlite, env, connectionId, collect, lowAlerts, storedRule, pending, payer, openAlert, openLegacyAlert,
    [Symbol.dispose]: () => sqlite.close() };
}

test('verified Kimi payer changes retire the old balance episode before a fresh low balance arrives', async t => {
  for (const replacement of [
    { title: 'different USD organization', account: replacementAccount, currency: 'USD', freshEpisode: true },
    { title: 'different organization and currency', account: 'china/new-wallet', currency: 'CNY', freshEpisode: false }
  ] as const) {
    await t.test(replacement.title, async () => {
      using f = await kimiAlertFixture();
      const original = await f.openAlert();
      await f.collect(unchangedAt, originalAccount, 'USD');
      assert.deepEqual(f.lowAlerts(), [original]);
      assert.equal(f.storedRule().active, original.id);
      assert.deepEqual(f.pending(), [original.id]);

      await f.collect(switchedAt, replacement.account, replacement.currency);
      assert.deepEqual(f.payer(), {
        account: await accountKey('moonshot', replacement.account), currency: replacement.currency, observedAt: switchedAt
      });
      const afterSwitch = { active: f.storedRule().active, pending: f.pending(), resolvedAt: f.lowAlerts()[0]!.resolvedAt };

      await f.collect(recoveredAt, replacement.account, replacement.currency, '1');
      const alerts = f.lowAlerts();
      const reopened = alerts.find(row => row.createdAt === recoveredAt);
      assert.deepEqual({
        afterSwitch, originalHistory: { ...alerts[0] }, openings: alerts.map(row => row.createdAt),
        finalActive: f.storedRule().active, finalPending: f.pending()
      }, {
        afterSwitch: { active: null, pending: [], resolvedAt: switchedAt },
        originalHistory: { ...original, resolvedAt: switchedAt },
        openings: replacement.freshEpisode ? [openedAt, recoveredAt] : [openedAt],
        finalActive: replacement.freshEpisode ? reopened?.id : null,
        finalPending: replacement.freshEpisode ? [reopened?.id] : []
      });
      assert.deepEqual(f.storedRule(), { currency: 'USD', threshold: '5', notify: 1,
        active: replacement.freshEpisode ? reopened?.id : null });
    });
  }
});

test('a Kimi payer change rearms a manually dismissed balance rule and preserves its resolution date', async () => {
  using f = await kimiAlertFixture();
  const original = await f.openAlert();
  f.sqlite.prepare('UPDATE alerts SET resolved_at=? WHERE id=?').run(unchangedAt, original.id!);
  assert.deepEqual(f.pending(), []);
  assert.equal(f.storedRule().active, original.id);

  await f.collect(switchedAt, replacementAccount, 'USD');
  await f.collect(recoveredAt, replacementAccount, 'USD', '1');
  const [closed, reopened] = f.lowAlerts();
  assert.deepEqual({ ...closed }, { ...original, resolvedAt: unchangedAt });
  assert.ok(reopened);
  assert.equal(reopened.createdAt, recoveredAt);
  assert.equal(f.storedRule().active, reopened.id);
  assert.deepEqual(f.pending(), [reopened.id]);
});

test('a same-payer Kimi bootstrap preserves a legacy alert and rejects equal-time and stale contradictory checkpoints', async () => {
  using f = await kimiAlertFixture();
  const original = await f.openLegacyAlert();
  await f.collect(unchangedAt, originalAccount, 'USD');
  const originalCheckpoint = { account: await accountKey('moonshot', originalAccount), currency: 'USD', observedAt: unchangedAt };
  assert.deepEqual(f.payer(), originalCheckpoint);
  await f.collect(unchangedAt, replacementAccount, 'USD');
  await f.collect(recoveredAt, originalAccount, 'USD');
  await f.collect(switchedAt, replacementAccount, 'USD');
  assert.deepEqual(f.payer(), originalCheckpoint, 'reject an older observation than the latest publication');
  await f.collect(recoveredAt, replacementAccount, 'USD');
  assert.deepEqual(f.payer(), originalCheckpoint, 'reject a contradictory observation tied with the latest publication');
  assert.deepEqual(f.lowAlerts(), [original]);
  assert.equal(f.storedRule().active, original.id);
  assert.deepEqual(f.pending(), [original.id]);
});


test('Kimi alert migration retires installed payer drift and preserves a verifiable current episode', async t => {
  const migration = readFileSync(new URL(
    '../../../packages/db/migrations/' + walletAlertEpochMigration, import.meta.url
  ), 'utf8');
  for (const switched of [false, true]) {
    await t.test(switched ? 'retire prior payer' : 'keep confirmed payer', async () => {
      using f = await kimiAlertFixture({ beforeWalletAlertEpochs: true });
      const original = await f.openAlert();
      if (switched) {
        await f.collect(switchedAt, replacementAccount, 'USD');
        assert.deepEqual(f.payer(), {
          account: await accountKey('moonshot', replacementAccount), currency: 'USD', observedAt: switchedAt
        });
        assert.deepEqual(f.lowAlerts(), [original]);
        assert.equal(f.storedRule().active, original.id);
        assert.deepEqual(f.pending(), [original.id]);
      }

      f.sqlite.exec(migration);
      assert.deepEqual(f.lowAlerts().map(row => ({ ...row })), [{ ...original, resolvedAt: switched ? switchedAt : null }]);
      assert.deepEqual(f.storedRule(), { currency: 'USD', threshold: '5', notify: 1, active: switched ? null : original.id });
      assert.deepEqual(f.pending(), switched ? [] : [original.id]);

      await f.collect(recoveredAt, switched ? replacementAccount : originalAccount, 'USD', '1');
      const openings = f.lowAlerts();
      assert.deepEqual(openings.map(row => row.createdAt), switched ? [openedAt, recoveredAt] : [openedAt]);
      assert.equal(f.storedRule().active, openings.at(-1)!.id);
    });
  }
});


test('Kimi alert migration records wall-clock retirement when a later same-payer receipt replaced the opening proof', async t => {
  const migration = readFileSync(new URL(
    '../../../packages/db/migrations/' + walletAlertEpochMigration, import.meta.url
  ), 'utf8');
  for (const delivered of [false, true]) {
    await t.test(delivered ? 'retain successful delivery history' : 'cancel pending delivery', async () => {
      using f = await kimiAlertFixture({ beforeWalletAlertEpochs: true });
      const original = await f.openAlert();
      if (delivered) {
        f.sqlite.prepare("UPDATE notification_outbox SET state='sent' WHERE alert_id=?").run(original.id!);
      }
      await f.collect(unchangedAt, originalAccount, 'USD', '1');
      assert.deepEqual(f.lowAlerts(), [original]);
      assert.equal(f.payer().observedAt, initialAt);
      assert.equal(f.sqlite.prepare('SELECT observed_at FROM moonshot_wallet_receipts WHERE connection_id=?')
        .get(f.connectionId)?.observed_at, unchangedAt);

      const migrationStartedAt = Date.now();
      f.sqlite.exec(migration);
      const migrationFinishedAt = Date.now();
      const [retired] = f.lowAlerts();
      assert.ok(retired);
      const resolvedAt = Date.parse(String(retired.resolvedAt));
      assert.ok(resolvedAt >= migrationStartedAt && resolvedAt <= migrationFinishedAt,
        'unproved retirement should record migration time, received ' + retired.resolvedAt);
      assert.deepEqual({ ...retired, resolvedAt: null }, { ...original });
      assert.equal(f.storedRule().active, null);
      assert.equal(f.sqlite.prepare('SELECT payer_checkpoint_at FROM balance_alert_details WHERE alert_id=?')
        .get(original.id!)?.payer_checkpoint_at, null);
      assert.deepEqual(f.pending(), []);
      assert.deepEqual(f.sqlite.prepare('SELECT state FROM notification_outbox WHERE alert_id=?')
        .all(original.id!).map(row => row.state), delivered ? ['sent'] : []);

      let sends = 0;
      await drainNotificationOutbox(f.env, 1, async () => {
        sends++;
        return new Response(null, { status: 204 });
      });
      assert.equal(sends, 0);
    });
  }
});
