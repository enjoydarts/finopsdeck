import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken } from '../../../packages/core/src/security.ts';
import { formatCalendarDate, t } from '../../../packages/i18n/src/index.ts';
import { claimContractReminderScan, getContractReminderSettings, queueContractReminders, saveContractReminderSettings } from '../src/lib/server/contract-reminders.ts';
import { runScheduler } from '../src/lib/server/collector.ts';
import { drainNotificationOutbox, queueNotificationTest, saveNotificationChannel } from '../src/lib/server/notifications.ts';

const now = Date.parse('2026-12-02T23:50:00Z');
const day = 86_400_000;
const slack = 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24);
const discord = 'https://discord.com/api/webhooks/123456789012345678/' + 'y'.repeat(64);

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      first: () => statement.get(...args) ?? null,
      all: () => ({ results: statement.all(...args) }),
      run: () => ({ meta: statement.run(...args) }),
      batchResult: () => statement.columns().length ? { results: statement.all(...args) } : { meta: statement.run(...args) }
    };
  }
  const db = {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(statement => statement.batchResult());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
  const env = { DB: db, DATA_ENCRYPTION_KEY_V1: createToken(),
    COLLECT_QUEUE: { send: () => assert.fail('unexpected collection job') } } as unknown as Env;
  sqlite.exec("INSERT INTO admin VALUES (1,'hash','https://admin.example','ja','Asia/Tokyo','USD','2026-01-01')");
  await saveNotificationChannel(env, 'slack', '', slack, true);
  function add(id: string, first: string, endsOn: string | null = null, connectionId: string | null = null) {
    sqlite.prepare(`INSERT INTO fixed_contracts(id,name,billing_mode,connection_id,url,cadence,starts_on,ends_on,first_renewal_on,
      amount,currency,tax_treatment) VALUES (?,?,?,?,'https://private.example/signed','monthly','2026-10-01',?,?,
      '123.45678','EUR','included')`).run(id, 'Service ' + id, connectionId ? 'connection' : 'manual', connectionId, endsOn, first);
  }
  const deliveries = () => sqlite.prepare("SELECT state FROM notification_outbox ORDER BY id").all().map(row => row.state);
  return { sqlite, env, add, deliveries };
}

test('Cron sends opt-in renewals on the UTC date through seven days ahead only once across scans and compaction', async ctx => {
  let clock = now;
  ctx.mock.method(Date, 'now', () => clock);
  const messages: string[] = [];
  ctx.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    messages.push(JSON.parse(String(init.body)).text);
    return new Response('ok');
  });
  const { env, sqlite, add, deliveries } = await fixture();
  try {
    add('today', '2026-12-02');
    add('seventh', '2026-12-09');
    add('eighth', '2026-12-10');
    add('past', '2026-12-01');
    add('ended', '2026-12-05', '2026-12-05');
    add('archived', '2026-12-03');
    sqlite.exec("UPDATE fixed_contracts SET archived_at='2026-11-05' WHERE id='archived'");
    await runScheduler(env);
    assert.deepEqual(deliveries(), []);
    assert.equal(messages.length, 0);

    assert.deepEqual(await getContractReminderSettings(env.DB), {enabled:false});
    await saveContractReminderSettings(env.DB, true);
    await runScheduler(env);
    await runScheduler(env);
    assert.equal(messages.length, 2);
    for (const [id, date] of [['today','2026-12-02'],['seventh','2026-12-09']]) {
      const message = messages.find(value => value.endsWith('/costs/contracts/' + id));
      assert.ok(message);
      assert.ok(message.includes('Service ' + id));
      assert.ok(message.includes(formatCalendarDate('ja', date) + ' (UTC)'));
      assert.ok(message.includes(t('ja', 'contracts.cycleAmount')));
      assert.ok(message.includes('123.45678') && message.includes('EUR'));
      assert.ok(message.includes(t('ja', 'contracts.renewalReminder')));
      assert.ok(!message.includes('private.example'));
    }
    assert.deepEqual(deliveries(), ['sent']);
    assert.equal(sqlite.prepare('SELECT last_test_at FROM notification_channels').get()?.last_test_at, null);
    clock += day;
    await runScheduler(env);
    await runScheduler(env);
    assert.equal(messages.length, 3);
    assert.ok(messages[2].endsWith('/costs/contracts/eighth'));
  } finally { sqlite.close(); }
});

test('pending reminders share channel retries and test queue without bypassing cancellation', async ctx => {
  ctx.mock.method(Date, 'now', () => now);
  const { env, sqlite, add, deliveries } = await fixture();
  try {
    await saveNotificationChannel(env, 'discord', '', discord, true);
    const revision = (kind: string) => String(sqlite.prepare('SELECT revision FROM notification_channels WHERE kind=?').get(kind)?.revision);
    add('keep', '2026-12-03');
    add('edit', '2026-12-04');
    add('archive', '2026-12-05');
    await saveContractReminderSettings(env.DB, true);
    assert.ok(await claimContractReminderScan(env.DB, now).first());
    await queueContractReminders(env.DB, now);
    assert.equal(deliveries().length, 6);
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision('slack'), now), 'queued');
    sqlite.exec(`UPDATE fixed_contracts SET first_renewal_on='2026-12-20',revision=revision+1 WHERE id='edit';
      UPDATE fixed_contracts SET archived_at='2026-12-02',revision=revision+1 WHERE id='archive';
      UPDATE fixed_contracts SET url='https://private.example/other',revision=revision+1 WHERE id='keep'`);
    await saveNotificationChannel(env, 'discord', revision('discord'), discord, true);
    const payloads: string[] = [];
    const request = async (_url: RequestInfo | URL, init?: RequestInit) => {
      const message = JSON.parse(String(init?.body)).text;
      payloads.push(message);
      return new Response('', {status: message.includes('/costs/contracts/') ? 503 : 200});
    };
    await drainNotificationOutbox(env, 3, request, () => now);
    assert.equal(payloads.length, 2);
    assert.ok(payloads.some(message => message.endsWith('/costs/contracts/keep')));
    assert.ok(payloads.includes(t('ja', 'notifications.testMessage')));
    assert.deepEqual(deliveries(), ['pending','sent']);
    await saveContractReminderSettings(env.DB, false);
    await drainNotificationOutbox(env, 3, request, () => now + day);
    assert.equal(payloads.length, 2);
    assert.deepEqual(deliveries(), ['sent']);
  } finally { sqlite.close(); }
});

test('scan and retry both check current explicit paid links and drop expired retries', async ctx => {
  ctx.mock.method(Date, 'now', () => now);
  const { linkContractCharge, listEligibleCharges } = await import('../src/lib/server/contracts.ts');
  const { env, sqlite, add, deliveries } = await fixture();
  try {
    sqlite.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('billing','digitalocean','Org','paused','2026-01-01',0)");
    const on = '2026-12-02';
    for (const id of ['paid','corrected','newly-paid','expired']) {
      add(id, on, null, 'billing');
      sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
        billing_currency,billed_cost,metric_id,grain,scope,completeness,observed_at,charge_period_start,charge_period_end)
        VALUES ('billing',?,'service/1','provider_api','invoice','EUR','123.45678','service.fee','billing_cycle','account',
        'complete','2026-12-02T12:00:00.000Z','2026-12-02T00:00:00.000Z','2026-12-03T00:00:00.000Z')`).run(id);
    }
    async function match(id: string) {
      const candidate = (await listEligibleCharges(env.DB, id, on)).find(charge => charge.sourceRecordKey === id);
      assert.ok(candidate);
      return linkContractCharge(env.DB, id, 1, on, id, candidate.evidence);
    }
    assert.ok(await match('paid'));
    assert.ok(await match('corrected'));
    sqlite.exec("UPDATE cost_records SET billed_cost='99' WHERE source_record_key='corrected'");
    await saveContractReminderSettings(env.DB, true);
    assert.ok(await claimContractReminderScan(env.DB, now).first());
    await queueContractReminders(env.DB, now);
    assert.equal(deliveries().length, 3);
    assert.ok(await match('newly-paid'));
    assert.equal(deliveries().length, 2);
    const messages: string[] = [];
    const request = async (_url: RequestInfo | URL, init?: RequestInit) => {
      messages.push(JSON.parse(String(init?.body)).text);
      return new Response('', {status:503});
    };
    await drainNotificationOutbox(env, 3, request, () => now);
    assert.deepEqual(messages.map(message => message.split('/').at(-1)).sort(), ['corrected','expired']);
    sqlite.exec("UPDATE cost_records SET billed_cost='123.45678' WHERE source_record_key='corrected'");
    await drainNotificationOutbox(env, 3, request, () => now + 300_000);
    assert.equal(messages.length, 3);
    assert.ok(messages[2].endsWith('/costs/contracts/expired'));
    await drainNotificationOutbox(env, 3, request, () => now + day);
    assert.equal(messages.length, 3);
    assert.deepEqual(deliveries(), []);
  } finally { sqlite.close(); }
});

test('only enabled destinations reserve a daily scan and a failed scan can recover without duplicate events', async () => {
  const { env, sqlite, add, deliveries } = await fixture();
  const db = env.DB;
  const claim = (at: number) => claimContractReminderScan(db, at).first();
  const changes = () => sqlite.prepare('SELECT total_changes() AS n').get()?.n;
  try {
    const baseline = changes();
    assert.equal(await claim(now), null);
    assert.equal(changes(), baseline);
    await saveContractReminderSettings(db, true);
    sqlite.exec('UPDATE notification_channels SET enabled = 0');
    assert.equal(await claim(now), null);
    sqlite.exec('UPDATE notification_channels SET enabled = 1');
    add('daily', '2026-12-09');
    const racers = await Promise.all([claim(now),claim(now)]);
    assert.equal(racers.filter(Boolean).length, 1);
    sqlite.exec("CREATE TRIGGER stop_scan BEFORE INSERT ON contract_renewal_reminders BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    await assert.rejects(queueContractReminders(db, now), /interrupted/);
    assert.equal(await claim(now + 1), null);
    sqlite.exec('DROP TRIGGER stop_scan');
    const retry = now + 10 * 60_000;
    assert.ok(await claim(retry));
    await queueContractReminders(db, now);
    assert.deepEqual(deliveries(), []);
    await queueContractReminders(db, retry);
    assert.deepEqual(deliveries(), ['pending']);
    assert.equal(await claim(retry + 60_000), null);
    assert.ok(await claim(Date.parse('2026-12-04T00:00:00Z')));
  } finally { sqlite.close(); }
});

test('edits preserving the renewal update every pending delivery while each successful destination stays complete', async ctx => {
  let clock = now;
  ctx.mock.method(Date, 'now', () => clock);
  const { env, sqlite, add } = await fixture();
  const attempts: { destination: string; message: string }[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    const destination = url === slack ? 'slack' : 'discord';
    attempts.push({ destination, message: payload.text ?? payload.content });
    return new Response('', { status: destination === 'discord' && clock === now ? 503 : 200 });
  });
  try {
    await saveNotificationChannel(env, 'discord', '', discord, true);
    add('amended', '2026-12-05');
    await saveContractReminderSettings(env.DB, true);
    assert.ok(await claimContractReminderScan(env.DB, now).first());
    await queueContractReminders(env.DB, now);
    sqlite.exec(`UPDATE fixed_contracts SET name='New quote',amount='65.43',ends_on='2026-12-31',
      revision=revision+1 WHERE id='amended'`);
    await runScheduler(env);
    assert.equal(attempts.length, 2);
    assert.ok(attempts.every(({message}) => message.includes('New quote') && message.includes('65.43')));
    sqlite.exec("UPDATE fixed_contracts SET name='Final quote',amount='89.12',revision=revision+1 WHERE id='amended'");
    clock += day;
    await runScheduler(env);
    await runScheduler(env);
    assert.deepEqual(attempts.map(attempt => attempt.destination).sort(), ['discord','discord','slack']);
    assert.ok(attempts[2].message.includes('Final quote') && attempts[2].message.includes('89.12'));
  } finally { sqlite.close(); }
});

test('due-today renewals created or rescheduled after a daily scan reach the same Cron drain before midnight', async ctx => {
  let clock = now;
  ctx.mock.method(Date, 'now', () => clock);
  const messages: string[] = [];
  ctx.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    messages.push(JSON.parse(String(init.body)).text.split('/').at(-1));
    return new Response('');
  });
  const { env, sqlite, add } = await fixture();
  try {
    await saveContractReminderSettings(env.DB, true);
    add('rescheduled', '2026-12-30');
    add('extended', '2026-12-02', '2026-12-02');
    await runScheduler(env);
    sqlite.exec("UPDATE fixed_contracts SET name='New name',revision=revision+1 WHERE id='rescheduled'");
    assert.equal(await claimContractReminderScan(env.DB, clock).first(), null);
    add('late', '2026-12-02');
    clock += 60_000;
    await runScheduler(env);
    assert.deepEqual(messages, ['late']);
    sqlite.exec("UPDATE fixed_contracts SET first_renewal_on='2026-12-02',revision=revision+1 WHERE id='rescheduled'");
    sqlite.exec("UPDATE fixed_contracts SET ends_on=NULL,revision=revision+1 WHERE id='extended'");
    clock = Date.parse('2026-12-02T23:59:59.000Z');
    await runScheduler(env);
    assert.deepEqual(messages.sort(), ['extended','late','rescheduled']);
  } finally { sqlite.close(); }
});

test('creating a renewal during an active reservation schedules another scan without stealing the lease', async () => {
  const { env, sqlite, add, deliveries } = await fixture();
  try {
    await saveContractReminderSettings(env.DB, true);
    assert.ok(await claimContractReminderScan(env.DB, now).first());
    add('one', '2026-12-02');
    assert.equal(await claimContractReminderScan(env.DB, now + 1).first(), null);
    await queueContractReminders(env.DB, now);
    assert.ok(await claimContractReminderScan(env.DB, now + 2).first());
    await queueContractReminders(env.DB, now + 2);
    assert.deepEqual(deliveries(), ['pending']);
    assert.equal(await claimContractReminderScan(env.DB, now + 3).first(), null);
  } finally { sqlite.close(); }
});

test('a quote edit between the scan read and insert preserves the reservation for a due-today renewal', async () => {
  const { env, sqlite, add, deliveries } = await fixture();
  try {
    await saveContractReminderSettings(env.DB, true);
    add('concurrent-edit', '2026-12-02');
    assert.ok(await claimContractReminderScan(env.DB, now).first());
    const db = {
      prepare: env.DB.prepare.bind(env.DB),
      batch(statements: D1PreparedStatement[]) {
        sqlite.exec("UPDATE fixed_contracts SET amount='75',revision=revision+1 WHERE id='concurrent-edit'");
        return env.DB.batch(statements);
      }
    } as D1Database;
    await queueContractReminders(db, now);
    assert.deepEqual(deliveries(), ['pending']);
    assert.equal(await claimContractReminderScan(env.DB, now + 1).first(), null);
  } finally { sqlite.close(); }
});

test('recording a Cloudflare invoice does not cancel an existing payment reminder', async () => {
  const {encryptCredentials}=await import('../../../packages/core/src/security.ts');
  const {recordCloudflareFixedInvoice,unlinkContractCharge,loadContractLinkForRenewal}=
    await import('../src/lib/server/contracts.ts');
  const {env,sqlite,add,deliveries}=await fixture();
  try {
    const db=env.DB;
    const date='2026-12-02';
    sqlite.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('cloud','cloudflare','Cloud','connected','2026-01-01',0)");
    sqlite.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES(?,?)').run('cloud',
      await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1,'cloud',{accountId:'c'.repeat(32)}));
    add('cloud-renewal',date,null,'cloud');
    await saveContractReminderSettings(db,true);
    assert.ok(await claimContractReminderScan(db,now).first());
    await queueContractReminders(db,now);
    assert.deepEqual(deliveries(),['pending']);
    assert.equal(await recordCloudflareFixedInvoice(db,env.DATA_ENCRYPTION_KEY_V1,'cloud-renewal',1,date,0,{
      invoiceNumber:'IN-1111',lineNumber:'2',issuedOn:date,serviceStart:date,serviceEnd:'2027-01-01',
      currency:'EUR',amount:'123.45678',attested:true
    },new Date(now)),true);
    assert.deepEqual(deliveries(),['pending']);
    const messages:string[]=[];
    const request=async (_url:RequestInfo|URL, init?:RequestInit)=>{
      messages.push(JSON.parse(String(init?.body)).text);
      return new Response('ok');
    };
    await drainNotificationOutbox(env,3,request,()=>now);
    assert.equal(messages.length,1);
    const match=await loadContractLinkForRenewal(db,'cloud-renewal',date);
    assert.equal(match?.status,'recorded');
    assert.equal(await unlinkContractCharge(db,'cloud-renewal',2,match.id),true);
    await drainNotificationOutbox(env,3,request,()=>now);
    assert.equal(messages.length,1);
    assert.deepEqual(deliveries(),['sent']);

    add('already-recorded',date,null,'cloud');
    assert.equal(await recordCloudflareFixedInvoice(db,env.DATA_ENCRYPTION_KEY_V1,'already-recorded',1,date,0,{
      invoiceNumber:'IN-1111',lineNumber:'3',issuedOn:date,serviceStart:date,serviceEnd:'2027-01-01',
      currency:'EUR',amount:'123.45678',attested:true
    },new Date(now)),true);
    assert.ok(await claimContractReminderScan(db,now).first());
    await queueContractReminders(db,now);
    await drainNotificationOutbox(env,3,request,()=>now);
    assert.equal(messages.length,2);
    assert.match(messages[1]!,/\/costs\/contracts\/already-recorded$/);
    assert.deepEqual(deliveries(),['sent']);
  } finally {sqlite.close();}
});
