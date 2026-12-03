import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {
  claimCloudflareDailyBilling, cloudflareDailyBillingDate, finishCloudflareDailyBilling
} from '../src/lib/server/cloudflare-daily-billing.ts';

const afterSix = '2026-12-08T06:00:00.000Z';
const startedAt = Date.parse(afterSix);
const normalAt = '2026-12-08T05:59:30.000Z';
const previousDay = '2026-12-07';
const payer = 'a'.repeat(64);

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  const directory = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(directory).filter(name=>name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file,directory),'utf8'));
  }
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sqlite.prepare(query);
    return {
      bind: (...params:SQLInputValue[])=>prepare(query,params),
      run: ()=>({meta:statement.run(...args)}),
      first: ()=>statement.get(...args) ?? null
    };
  }
  const db = {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(statement=>statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
    }
  } as unknown as D1Database;
  sqlite.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at)
    VALUES ('cf-one','cloudflare','Cloudflare','connected',?,100000,?),
      ('cf-peer','cloudflare','Different Cloudflare','connected',?,200000,?),
      ('github','github','GitHub','connected',?,300000,?)`).run(normalAt,normalAt,normalAt,normalAt,normalAt,normalAt);
  sqlite.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='cf-one' WHERE id=1");
  const enable = (id = 'cf-one') => sqlite.prepare(`UPDATE cost_anomaly_notification_settings
    SET cloudflare_connection_id=?,cloudflare_daily_billing_enabled=1 WHERE id=1`).run(id);
  const connection = (id = 'cf-one') => sqlite.prepare("SELECT status,due_at,last_collected_at,lease_token,lease_until FROM connections WHERE id=?").get(id)!;
  const run = () => sqlite.prepare('SELECT connection_id,generation,charge_date,started_at,finished_at,state FROM cloudflare_daily_billing_run').get();
  const claim = (now=startedAt,id='cf-one',collectedAt=normalAt,generation=0) =>
    claimCloudflareDailyBilling(db,{connectionId:id,generation,observedAt:collectedAt},now);
  return {sqlite,db,claim,enable,connection,run,[Symbol.dispose]:()=>sqlite.close()};
}

test('automatic Cloudflare dates become eligible at 06:00 UTC and require opt-in and a completed snapshot', async () => {
  using f = fixture();
  assert.equal(cloudflareDailyBillingDate(Date.parse('2026-12-08T05:59:59.999Z')),null);
  assert.equal(cloudflareDailyBillingDate(startedAt),previousDay);
  assert.equal(await f.claim(),null);
  f.enable();
  assert.equal(await f.claim(startedAt,'github'),null);
  assert.equal(await f.claim(startedAt,'cf-peer'),null);
  assert.equal(await f.claim(startedAt,'cf-one',afterSix),null);
  assert.equal(await f.claim(startedAt,'cf-one',normalAt,1),null);
  assert.equal(await f.claim(startedAt-1),null);
  assert.equal(f.run(),undefined);

  const [one,two] = await Promise.all([f.claim(),f.claim()]);
  assert.ok(one?.leaseToken || two?.leaseToken);
  assert.equal(Number(Boolean(one))+Number(Boolean(two)),1);
  assert.deepEqual(Object.values(f.connection()),['connected',100000,normalAt,(one ?? two)!.leaseToken,startedAt+60_000]);
  assert.equal(f.run()?.state,'running');
  assert.equal(f.run()?.charge_date,previousDay);
});

test('automatic Cloudflare requests wait for manual history, skip saved dates, and isolate a failed read', async () => {
  using f = fixture();
  f.enable();
  f.sqlite.exec("INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('cf-one','2026-12-03','2026-12-05','pending')");
  assert.equal(await f.claim(),null);
  f.sqlite.exec("UPDATE connection_backfills SET status = 'completed'");
  const saved = f.sqlite.prepare("INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges) VALUES ('cf-one',?,?,?,?)");
  saved.run(previousDay,afterSix,payer,'[]');
  assert.equal(await f.claim(),null);
  f.sqlite.exec('DELETE FROM cloudflare_daily_billing_receipts');
  const claim = await f.claim();
  assert.ok(claim);
  await f.db.batch(finishCloudflareDailyBilling(f.db,claim,afterSix,true));
  assert.equal(f.run()?.state,'failed');
  assert.deepEqual(Object.values(f.connection()),['connected',100000,normalAt,null,null]);
  assert.equal(await f.claim(startedAt+600_000),null);
  f.enable('cf-peer');
  assert.equal(await f.claim(startedAt+600_000,'cf-peer'),null);
  const next = await f.claim(startedAt+86_400_000,'cf-peer');
  assert.equal(next?.historyDate,'2026-12-08');
});

test('automatic Cloudflare finish reads persisted receipt quality and cannot publish after scope cancellation', async () => {
  using f = fixture();
  f.enable();
  const claim = await f.claim();
  assert.ok(claim);
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_daily_billing_enabled=0");
  assert.equal(f.run()?.state,'canceled');
  assert.equal(f.connection().lease_token,null);
  await f.db.batch(finishCloudflareDailyBilling(f.db,claim,afterSix,false));
  assert.equal(f.run()?.state,'canceled');
  f.enable();
  assert.equal(await f.claim(),null);

  for (const [offset,charges,status] of [
    [1,'[]','no_data'],
    [2,JSON.stringify([['USD','cloudflare.daily_billed_usage_cost',null,'2026-12-01T00:00:00.000Z',null]]),'partial'],
    [3,JSON.stringify([['USD','cloudflare.daily_billed_usage_cost','0','2026-12-01T00:00:00.000Z',false]]),'recorded']
  ] as const) {
    const now = startedAt + offset*86_400_000;
    const attempt = await f.claim(now);
    assert.ok(attempt);
    const receipt = new Date(now+1).toISOString();
    f.sqlite.prepare("INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges) VALUES ('cf-one',?,?,?,?)")
      .run(attempt.historyDate,receipt,payer,charges);
    await f.db.batch(finishCloudflareDailyBilling(f.db,attempt,receipt,false));
    assert.equal(f.run()?.state,status);
    assert.equal(f.connection().lease_token,null);
  }
});

test('removing a selected Cloudflare connection clears the opt-in while retaining the automatic daily cap', async () => {
  using f = fixture();
  f.enable();
  assert.ok(await f.claim());
  f.sqlite.exec("DELETE FROM connections WHERE id='cf-one'");
  const settings = f.sqlite.prepare(`SELECT cloudflare_connection_id,cloudflare_daily_billing_enabled
    FROM cost_anomaly_notification_settings WHERE id=1`).get()!;
  assert.deepEqual(Object.values(settings),[null,0]);
  f.enable('cf-peer');
  assert.equal(await f.claim(startedAt,'cf-peer'),null);
});
