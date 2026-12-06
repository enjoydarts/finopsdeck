import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import { budgetRuleSettings, parseBudgetTarget, removeBudgetRule, saveBudgetRule } from '../src/lib/server/alert-thresholds.ts';
import { loadDashboardBudget } from '../src/lib/server/dashboard-budget.ts';

const payer = 'a'.repeat(64);
const other = 'b'.repeat(64);
const dayOne = '2026-12-01';
const dayTwo = '2026-12-02';
const ready = moonshotReportingDay(dayOne).readyAt;
const nextReady = moonshotReportingDay(dayTwo).readyAt;

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sql.limits.exprDepth = 100;
  sql.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('kimi','moonshot','Organization','connected','2026-11-01',0)");
  let beforeWrite: (() => void) | undefined;
  function prepare(query: string, args: SQLInputValue[] = []) {
    return {
      bind: (...values: SQLInputValue[]) => prepare(query,values),
      all: () => ({results:sql.prepare(query).all(...args)}),
      first: () => sql.prepare(query).get(...args) ?? null,
      run: () => {
        beforeWrite?.();
        return {meta:sql.prepare(query).run(...args)};
      }
    };
  }
  const db = {prepare, batch:(statements: ReturnType<typeof prepare>[]) => statements.map(stmt => stmt.all())} as unknown as D1Database;
  function bill(date: string, amount: string, currency = 'USD', sourceAccount = payer) {
    const day = moonshotReportingDay(date);
    const source = 'https://platform.kimi.'+(currency === 'CNY' ? 'com' : 'ai')+'/docs/admin-api/billing-daily-bills';
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('kimi',?,'moonshot/1','provider_api',?,?,?,?,?,?,?,?,'daily','account','complete',?)`)
      .run(JSON.stringify([moonshotDailyCharge,sourceAccount,date]),source,sourceAccount,currency,
        day.periodStart,day.periodEnd,date,amount,moonshotDailyCharge,day.readyAt);
  }
  const settings = (asOf = ready) => budgetRuleSettings(db,new Date(asOf));
  const overview = async (asOf = ready) => (await loadDashboardBudget(db,{now:new Date(asOf)})).rows[0];
  const save = (target: Parameters<typeof saveBudgetRule>[1], revision = '', threshold = '10', asOf = ready) =>
    saveBudgetRule(db,target,revision,threshold,true,new Date(asOf));
  function recordAlert(sourceAccount: string) {
    sql.prepare(`INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,
      threshold,period_start,period_end,created_at,resolved_at,source_account_key)
      VALUES ('old','kimi','budget_threshold','account',?,'USD','money','20','10','10',
        '2026-10-31T16:00:00.000Z','2026-11-30T16:00:00.000Z',?,?,?)`).run(moonshotDailyCharge,ready,ready,sourceAccount);
  }
  return {sql,db,bill,settings,overview,save,recordAlert,beforeWrite:(callback?:()=>void) => {beforeWrite=callback;},
    [Symbol.dispose]:() => sql.close()};
}

test('Kimi settings bind the native payer through a stale-form token and reject unproved targets',async () => {
  using f = fixture();
  assert.deepEqual(await f.settings(),[]);
  f.sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('kimi','account',?,'cost','99','money','USD','api','actual','account','complete',?,?,?)`)
    .run(moonshotDailyCharge,'2026-12-02T00:00:00.000Z','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z');
  assert.deepEqual(await f.settings(),[]);
  f.bill(dayOne,'0','CNY');
  const [target] = await f.settings();
  assert.ok(target?.available && target.payerToken);
  const {connectionId,resourceId,metricId,currency,payerToken} = target;
  assert.deepEqual([resourceId,metricId,currency,target.coverage,target.measurement],['account',moonshotDailyCharge,'CNY','account','daily']);
  const form = parseBudgetTarget(JSON.stringify([connectionId,resourceId,metricId,currency,payerToken]));
  assert.ok(form);
  assert.doesNotMatch(JSON.stringify(target),new RegExp(payer));
  assert.equal(await f.save({...form,currency:'USD'}),'changed');
  assert.equal(await f.save({...form,resourceId:'project/123'}),'changed');
  assert.equal(await f.save({...form,payerToken:undefined}),'changed');
  f.sql.exec("DELETE FROM cost_records");
  f.bill(dayOne,'4','CNY',other);
  assert.equal(await f.save(form),'changed');
  const [newTarget] = await f.settings();
  assert.ok(newTarget?.available);
  assert.equal(await f.save(newTarget),'saved');
  assert.equal(f.sql.prepare('SELECT source_account_key FROM budget_rules').get()?.source_account_key,other);
  assert.doesNotMatch(JSON.stringify(await f.settings()),new RegExp(other));
  assert.doesNotMatch(JSON.stringify(await f.overview()),new RegExp(other));
});

test('Kimi Overview uses verified Shanghai-month bills including zero and leaves missing days unknown',async () => {
  using f = fixture();
  f.bill('2026-11-29','13');
  f.bill(dayOne,'0');
  const [target] = await f.settings();
  assert.ok(target);
  assert.equal(await f.save(target),'saved');
  f.sql.prepare(`INSERT INTO budget_observations VALUES
    ('kimi','account',?,'USD',0,'account','daily','2026-12-01T00:00:00.000Z','2027-01-01T00:00:00.000Z',
      '42',?,'42','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z',NULL)`).run(moonshotDailyCharge,ready);
  for (const at of ['2026-11-30T16:00:00.000Z','2026-12-01T22:59:59.999Z']) {
    assert.equal((await f.settings(at))[0]?.available,true);
    const row = await f.overview(at);
    assert.deepEqual([row?.periodStart,row?.periodEnd,row?.reportingTimeZone,row?.state,row?.amount,row?.difference],
      ['2026-11-30T16:00:00.000Z','2026-12-31T16:00:00.000Z','Asia/Shanghai','waiting',null,null]);
  }
  const zero = await f.overview();
  assert.deepEqual([zero?.state,zero?.amount,zero?.difference],['ready','0','10']);
  const gap = await f.overview(nextReady);
  assert.deepEqual([gap?.state,gap?.amount,gap?.observedAt],['waiting',null,null]);
  f.bill(dayTwo,'10.00001');
  const over = await f.overview(nextReady);
  assert.deepEqual([over?.state,over?.amount,over?.difference],['ready','10.00001','-0.00001']);
  f.sql.exec("UPDATE connections SET status='partial',last_error='timeout',last_attempt_at="+(Date.parse(nextReady)+1));
  assert.equal((await f.overview(new Date(Date.parse(nextReady)+1).toISOString()))?.state,'collection_error');
  f.sql.exec("UPDATE connections SET status='paused'");
  assert.equal((await f.settings(nextReady))[0]?.available,false);
  assert.equal((await f.overview(nextReady))?.state,'paused');
});

test('Kimi edits cannot follow a replacement payer or write against changed evidence or revision',async () => {
  using f = fixture();
  f.bill(dayOne,'3');
  const [target] = await f.settings();
  assert.ok(target);
  f.beforeWrite(() => f.bill(dayOne,'4'));
  assert.equal(await f.save(target),'changed');
  f.beforeWrite();
  assert.equal(await f.save(target),'saved');
  const [saved] = await f.settings();
  assert.ok(saved?.rule);
  assert.equal(await f.save(saved,'stale','2'),'changed');
  assert.equal(await f.save(saved,saved.rule.revision),'saved');
  assert.equal((await f.settings())[0]?.rule?.revision,saved.rule.revision);
  f.beforeWrite(() => f.sql.exec("UPDATE connections SET status='paused'"));
  assert.equal(await f.save(saved,saved.rule.revision,'2'),'changed');
  f.beforeWrite();
  f.sql.exec("UPDATE connections SET status='connected'; DELETE FROM cost_records");
  f.bill(dayOne,'12','USD',other);
  const [unavailable] = await f.settings();
  assert.equal(unavailable?.available,false);
  assert.equal(await f.save(saved,saved.rule.revision,'2'),'changed');
  const replaced = await f.overview();
  assert.deepEqual([replaced?.state,replaced?.amount,replaced?.difference],['waiting',null,null]);
  assert.equal(await removeBudgetRule(f.db,saved,saved.rule.revision),true);
  const [fresh] = await f.settings();
  assert.ok(fresh?.available);
  f.beforeWrite(() => f.recordAlert(payer));
  assert.equal(await f.save(fresh),'changed');
  assert.deepEqual(await f.settings(),[]);
  f.sql.exec('DELETE FROM threshold_alerts');
  f.beforeWrite(() => f.recordAlert(other));
  assert.equal(await f.save(fresh),'saved');
});

test('the save rejects a write after the next Shanghai bill becomes reportable',async t => {
  using f = fixture();
  f.bill(dayOne,'3');
  const beforeCutoff = '2026-12-02T22:59:59.999Z';
  const [target] = await f.settings(beforeCutoff);
  assert.ok(target?.available);
  t.mock.timers.enable({apis:['Date'],now:Date.parse(beforeCutoff)});
  // Only override the two-argument wall clock. Receipt normalization uses three arguments.
  f.sql.function('strftime',(_format,source) => { assert.equal(source,'now'); return nextReady; });
  assert.equal(await saveBudgetRule(f.db,target,'','9',true),'changed');
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM budget_rules').get()?.count,0);
});

test('Kimi keeps a single native-currency rule per connection and validates payer key bytes',async () => {
  using f = fixture();
  f.bill(dayOne,'5','USD');
  const [target] = await f.settings();
  assert.ok(target);
  assert.equal(await f.save(target),'saved');
  const mutate = f.sql.prepare('UPDATE budget_rules SET source_account_key=?');
  for (const bad of ['short','A'.repeat(64),'f'.repeat(63)+'g','f'.repeat(64)+'\0hidden']) {
    assert.throws(() => mutate.run(bad),/CHECK/);
    assert.throws(() => f.recordAlert(bad),/CHECK/);
  }
  f.sql.exec('DELETE FROM cost_records');
  f.bill(dayOne,'7','CNY',other);
  const [saved,...otherTargets] = await f.settings();
  assert.ok(saved?.rule);
  assert.deepEqual([saved.available,saved.currency,otherTargets.length],[false,'USD',0]);
  assert.throws(() => f.sql.prepare(`INSERT INTO budget_rules
    (connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision,source_account_key)
    VALUES ('kimi','account',?,'CNY','account','daily','5',0,'new',?)`).run(moonshotDailyCharge,other),/UNIQUE/);
  assert.equal((await f.overview())?.amount,null);
  assert.equal(await removeBudgetRule(f.db,saved,saved.rule.revision),true);
  const [fresh] = await f.settings();
  assert.ok(fresh?.available && fresh.currency==='CNY');
  assert.equal(await f.save(fresh),'saved');
  assert.deepEqual([(await f.overview())?.amount,(await f.overview())?.currency],['7','CNY']);
});

test('scoped Kimi budget anchors the released Shanghai day to the saved payer', async () => {
  using f = fixture();
  f.bill(dayOne,'0');
  const [target] = await f.settings();
  assert.ok(target);
  assert.equal(await f.save(target),'saved');
  const scope = {connectionId:'kimi',currency:'USD',from:dayOne,to:dayOne};
  const beforeRelease = await loadDashboardBudget(f.db,{now:new Date(Date.parse(ready)-1),scope});
  assert.equal(beforeRelease.scopedEmptyReason,'period_mismatch');
  const released = await loadDashboardBudget(f.db,{now:new Date(ready),scope});
  assert.deepEqual(released.rows.map(row => [row.amount,row.actualThrough,row.reportingTimeZone]),
    [['0','2026-12-01T16:00:00.000Z','Asia/Shanghai']]);

  f.sql.exec('DELETE FROM cost_records');
  f.bill(dayOne,'4','USD',other);
  const replacement = await loadDashboardBudget(f.db,{now:new Date(ready),scope});
  assert.equal(replacement.scopedEmptyReason,'period_mismatch');
  const full = await loadDashboardBudget(f.db,{now:new Date(ready),scope:{...scope,to:'2026-12-31'}});
  assert.deepEqual(full.rows.map(row => [row.state,row.amount,row.actualThrough]),[['waiting',null,undefined]]);
});
