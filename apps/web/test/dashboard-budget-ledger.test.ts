import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {openaiOrganizationCostRef} from '../../../packages/providers/src/cost-mapping.ts';
import {loadDashboardBudget} from '../src/lib/server/dashboard-budget.ts';
import {openRouterActivitySourceRef,openRouterWithdrawal} from '../src/lib/server/openrouter-activity-evidence.ts';

const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const monthStart = '2026-12-01T00:00:00.000Z';
const monthEnd = '2027-01-01T00:00:00.000Z';
const firstReceipt = '2026-12-02T09:00:00.000Z';
const snapshotReceipt = '2026-12-03T10:00:00.000Z';
const day = (date: number) => new Date(Date.UTC(2026,11,date)).toISOString();

function fixture(provider: 'openai' | 'openrouter') {
  const sql = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration,migrations),'utf8'));
  }
  function prepare(query: string, values: SQLInputValue[] = []) {
    return {
      bind: (...args: SQLInputValue[]) => prepare(query,args),
      all: async () => ({results:sql.prepare(query).all(...values)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const metricId = provider === 'openai' ? 'openai.daily_cost' : 'openrouter.daily_inference_cost';
  function connect(id: string) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected',?,0)`)
      .run(id,provider,id,monthStart);
  }
  connect('one');
  sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('one','account',?,'USD','account','daily','4',0,'initial')`).run(metricId);
  function cache(date: number, observedAt: string, amount: string, point = amount) {
    sql.prepare(`INSERT OR REPLACE INTO budget_observations VALUES
      ('one','account',?,'USD',0,'account','daily',?,?,?,?,?,?,?,NULL)`)
      .run(metricId,monthStart,monthEnd,amount,observedAt,point,day(date),day(date+1));
  }
  function snapshot(date: number, observedAt: string, amount: string) {
    for (const table of ['metric_current','observations']) {
      sql.prepare(`INSERT OR REPLACE INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
        quality,coverage,completeness,observed_at,period_start,period_end)
        VALUES ('one','account',?,'cost',?,'money','USD','api','actual','account','complete',?,?,?)`)
        .run(metricId,amount,observedAt,day(date),day(date+1));
    }
    sql.prepare(`UPDATE connections SET last_collected_at = ? WHERE id = 'one'`).run(observedAt);
  }
  function record(date: number, amount: string, observedAt: string, {currency = 'USD', id = 'one'} = {}) {
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metricId,'account',currency,day(date),day(date+1)]),provider === 'openai' ? 'openai/1' : 'openrouter/2',
        provider === 'openai' ? openaiOrganizationCostRef : openRouterActivitySourceRef,currency,day(date),day(date+1),amount,metricId,observedAt);
  }
  async function preview(at = snapshotReceipt) {
    const {rows:[row]} = await loadDashboardBudget(db,{now:new Date(at)});
    return [row?.state,row?.amount,row?.difference,row?.observedAt];
  }
  return {sql,db,metricId,connect,cache,snapshot,record,preview,[Symbol.dispose]:() => sql.close()};
}

test('OpenAI budget reflects signed daily ledger corrections using the same snapshot receipt',async () => {
  using f = fixture('openai');
  f.record(1,'2',firstReceipt);
  f.record(2,'5.000000000000000001',snapshotReceipt);
  f.snapshot(2,snapshotReceipt,'5.000000000000000001');
  f.cache(2,snapshotReceipt,'7.000000000000000001','5.000000000000000001');
  assert.deepEqual(await f.preview(),['ready','7.000000000000000001','-3.000000000000000001',snapshotReceipt]);
  const correctedAt = '2026-12-03T10:05:00.000Z';
  f.record(1,'-5.000000000000000001',correctedAt);
  assert.deepEqual(await f.preview(correctedAt),['ready','0','4',snapshotReceipt]);
  const foreignCurrencyAt = '2026-12-03T10:06:00.000Z';
  f.record(1,'18',foreignCurrencyAt,{currency:'EUR'});
  assert.deepEqual(await f.preview(correctedAt),['ready','0','4',snapshotReceipt]);
  assert.deepEqual(await f.preview(foreignCurrencyAt),['waiting',null,null,null]);
});

test('OpenRouter budget waits when an earlier day is withdrawn and recovers on a later explicit zero',async () => {
  using f = fixture('openrouter');
  f.record(1,'8',firstReceipt);
  f.record(2,'3',snapshotReceipt);
  f.snapshot(2,snapshotReceipt,'3');
  f.cache(2,snapshotReceipt,'11','3');
  assert.deepEqual(await f.preview(),['ready','11','-7',snapshotReceipt]);
  const withdrawnAt = '2026-12-03T10:05:00.000Z';
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,charge_period_start,charge_period_end,metric_id,grain,scope,completeness,observed_at)
    VALUES ('one',?,?,'provider_api',?,'USD',?,?,?,'daily','account','unknown',?)`)
    .run(JSON.stringify([openRouterWithdrawal,'2026-12-01']),openRouterWithdrawal,openRouterActivitySourceRef,
      day(1),day(2),f.metricId,withdrawnAt);
  f.connect('two');
  f.record(1,'7',withdrawnAt,{id:'two'});
  assert.deepEqual(await f.preview(withdrawnAt),['waiting',null,null,null]);
  const recoveredAt = '2026-12-03T10:06:00.000Z';
  f.record(1,'0',recoveredAt);
  assert.deepEqual(await f.preview(recoveredAt),['ready','3','1',snapshotReceipt]);
  // Reimporting the last covered day can update the current point without replacing its snapshot.
  const reimportedAt = '2026-12-03T10:07:00.000Z';
  f.record(2,'9',reimportedAt);
  f.sql.prepare(`UPDATE metric_current SET value = '9', observed_at = ?`).run(reimportedAt);
  assert.deepEqual(await f.preview(reimportedAt),['ready','9','-5',snapshotReceipt]);
  assert.deepEqual(await f.preview('2026-12-03T12:00:00.000Z'),['stale',null,null,snapshotReceipt]);
});

test('budget preview recovers a valid new snapshot whose collection-time cache write was skipped',async () => {
  using f = fixture('openrouter');
  f.record(1,'2',firstReceipt);
  f.snapshot(1,firstReceipt,'2');
  assert.deepEqual(await f.preview(firstReceipt),['waiting',null,null,null]);
  f.cache(1,firstReceipt,'2');
  f.record(2,'3',snapshotReceipt);
  f.snapshot(2,snapshotReceipt,'3');
  assert.deepEqual(await f.preview(),['ready','5','-1',snapshotReceipt]);
  const reimportedAt = '2026-12-03T10:00:30.000Z';
  f.record(2,'4',reimportedAt);
  f.sql.prepare("UPDATE metric_current SET value = '4', observed_at = ?").run(reimportedAt);
  assert.deepEqual(await f.preview(reimportedAt),['ready','6','-2',snapshotReceipt]);
  const fresh = '2026-12-03T10:02:00.000Z';
  f.sql.exec(`UPDATE connections SET status = 'partial', last_error = 'upstream_error',
    last_attempt_at = ${Date.parse('2026-12-03T10:01:00.000Z')}`);
  assert.deepEqual((await f.preview(fresh)).slice(0,3),['collection_error',null,null]);
  f.sql.exec("UPDATE connections SET status = 'paused'");
  assert.deepEqual(await f.preview(fresh),['paused',null,null,null]);
  f.sql.exec("UPDATE connections SET status = 'connected', generation = 1");
  assert.deepEqual(await f.preview(fresh),['waiting',null,null,null]);
});

test('a current daily budget requires every completed UTC day and ignores days outside its window',async () => {
  using f = fixture('openai');
  const receivedAt = '2026-12-31T10:00:00.000Z';
  for (let date = 0; date <= 31; date++) {
    if (date !== 15) f.record(date,date === 0 || date === 31 ? '900' : '1',
      date === 31 ? '2027-01-01T00:00:00.000Z' : receivedAt);
  }
  f.snapshot(30,receivedAt,'1');
  f.cache(30,receivedAt,'99','1');
  assert.deepEqual(await f.preview(receivedAt),['waiting',null,null,null]);
  f.record(15,'0',receivedAt);
  assert.deepEqual(await f.preview(receivedAt),['ready','29','-25',receivedAt]);
  f.sql.exec("UPDATE metric_current SET period_start = '2026-12-30T00:00:00Z'");
  assert.deepEqual(await f.preview(receivedAt),['waiting',null,null,null]);
  assert.deepEqual(await f.preview('2027-01-01T01:00:00.000Z'),['waiting',null,null,null]);
});
