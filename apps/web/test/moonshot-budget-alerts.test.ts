import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { moonshotDailyPeriod } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { accountKey, moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import { runCollection } from '../src/lib/server/collector.ts';
import { reconcileMoonshotBudget } from '../src/lib/server/moonshot-budget-alerts.ts';

const first = '2026-11-01T23:00:00.000Z';
const second = '2026-11-02T23:00:00.000Z';
const later = '2026-11-03T01:00:00.000Z';

async function fixture(region:'china'|'global'='global',save=true) {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.limits.exprDepth = 100;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('c','moonshot','Kimi','connected','2026-10-01',0);
    INSERT INTO admin VALUES (1,'hash','https://example.test','en','America/Los_Angeles','EUR','2026-10-01');
    INSERT INTO notification_channels(kind,revision,enabled,encrypted) VALUES ('slack','channel',1,'test')`);
  const key = createToken();
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run('c',await encryptCredentials(key,'c',{apiKey:'sk-admin-test',region}));
  const rule = {revision:'first',threshold:'1',currency:region==='china' ? 'CNY' : 'USD',
    sourceAccountKey:await accountKey('moonshot',region+'/org-one')};
  if (save) sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,
    threshold,notify,revision,source_account_key) VALUES ('c','account',?,?,'account','daily',?,1,?,?)`)
    .run(moonshotDailyCharge,rule.currency,rule.threshold,rule.revision,rule.sourceAccountKey);

  const calls:{budgetWrites:number;beforeBudget?:()=>void} = {budgetWrites:0};
  function prepare(query:string,args:SQLInputValue[] = []) {
    const stmt = sql.prepare(query);
    const all = () => ({results:stmt.all(...args)});
    const run = () => ({meta:stmt.run(...args)});
    return {query,bind:(...values:SQLInputValue[])=>prepare(query,values),
      first:()=>stmt.get(...args) ?? null,all,run,execute:()=>stmt.columns().length ? all() : run()};
  }
  const db = {prepare,batch(stmts:ReturnType<typeof prepare>[]) {
    if (stmts.some(stmt=>stmt.query.includes('current_rule AS') && stmt.query.includes('moonshot_budget_'))) {
      calls.budgetWrites++;
      calls.beforeBudget?.();
    }
    sql.exec('BEGIN');
    try {
      const result = stmts.map(stmt=>stmt.execute());
      sql.exec('COMMIT');
      return result;
    } catch (error) {sql.exec('ROLLBACK');throw error;}
  }} as unknown as D1Database;
  async function collect(at:string,minor:number|null|'unavailable',historyDate?:string,org='org-one') {
    const leaseToken = crypto.randomUUID();
    sql.prepare("UPDATE connections SET lease_token=?,lease_until=?,processing_until=NULL WHERE id='c'")
      .run(leaseToken,Date.now()+60_000);
    if (historyDate) sql.prepare(`INSERT OR REPLACE INTO connection_backfills(connection_id,next_date,end_date,status)
      VALUES ('c',?,?,'pending')`).run(historyDate,historyDate);
    const date = historyDate ?? moonshotDailyPeriod(at).reportedDate;
    const empty = {data:[],next:null,has_more:false};
    const replies:Record<string,unknown> = {organizations:{id:org},account:{
      available_balance:0,total_consume:0,total_recharge_amount:0,total_voucher_amount:0},
      daily_bills:minor==='unavailable' ? new Response(null,{status:403}) : {...empty,data:minor===null ? [] : [
        {date,total_fee:minor,recharge_fee:minor,voucher_fee:0,model_details:[]}]},
      product_bills:empty,completions:empty,projects:{data:[]},rate_limits:{
        max_concurrency:1,max_requests_per_minute:10,max_token_per_minute:100,max_token_per_day:1000}};
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async input => {
      const reply = replies[new URL(String(input)).pathname.split('/').at(-1)!];
      requests++;
      assert.notEqual(reply,undefined);
      return reply instanceof Response ? reply : Response.json(reply);
    };
    try {
      await runCollection({DB:db,DATA_ENCRYPTION_KEY_V1:key} as Env,
        {connectionId:'c',generation:0,leaseToken,observedAt:at,historyDate},()=>at);
    } finally {globalThis.fetch = original;}
    assert.equal(requests,historyDate ? 4 : 7);
  }
  const values = (query:string) => sql.prepare(query).all().map(Object.values);
  const observed = () => values('SELECT amount,point_value,point_period_end FROM budget_observations');
  const alerts = () => values('SELECT currency,amount,resolved_at,source_account_key FROM threshold_alerts ORDER BY period_end');
  const pending = () => values("SELECT channel FROM notification_outbox WHERE state='pending' AND threshold_alert_id IS NOT NULL");
  return {calls,rule,sql,db,collect,observed,alerts,pending,[Symbol.dispose]:()=>sql.close()};
}

test('Kimi crosses once at its exact native limit and resolves only on a measured 95% recovery',async()=>{
  for (const region of ['global','china'] as const) {
    using f = await fixture(region);
    await f.collect(first,95_000);
    await f.collect(second,5_001);
    await f.collect(later,5_001,'2026-11-02');
    const crossing = [[f.rule.currency,'1.00001',null,f.rule.sourceAccountKey]];
    assert.deepEqual(f.alerts(),crossing);
    assert.deepEqual(f.pending(),[['slack']]);
    await f.collect('2026-11-03T02:00:00.000Z',null,'2026-11-01');
    assert.deepEqual(f.observed(),[]);
    assert.deepEqual(f.alerts(),crossing);
    assert.deepEqual(f.pending(),[['slack']]);
    await f.collect('2026-11-03T03:00:00.000Z',90_000,'2026-11-01');
    assert.deepEqual(f.alerts(),[[f.rule.currency,'0.95001',null,f.rule.sourceAccountKey]]);
    const recovered = '2026-11-03T04:00:00.000Z';
    await f.collect(recovered,5_000,'2026-11-02');
    assert.deepEqual(f.alerts(),[[f.rule.currency,'0.95',recovered,f.rule.sourceAccountKey]]);
    assert.deepEqual(f.pending(),[]);
    await f.collect('2026-11-03T05:00:00.000Z',20_000,'2026-11-02');
    assert.deepEqual(f.observed(),[['1.1','0.2','2026-11-02T16:00:00.000Z']]);
    assert.equal(f.alerts().length,1);
    assert.deepEqual(f.pending(),[]);
  }
});

test('a missing day withholds the monthly crossing until an explicit zero fills it',async()=>{
  using f = await fixture();
  await f.collect(second,100_000);
  assert.deepEqual([f.observed(),f.alerts(),f.pending()],[[],[],[]]);
  await f.collect(later,0,'2026-11-01');
  assert.deepEqual(f.observed(),[['1','1','2026-11-02T16:00:00.000Z']]);
  assert.deepEqual(f.alerts(),[['USD','1',null,f.rule.sourceAccountKey]]);
});

test('a payer-only change invalidates the assessment and cannot transfer or resolve the crossing',async()=>{
  using f = await fixture();
  await f.collect(first,100_000);
  const before = f.alerts();
  assert.equal(before.length,1);
  await f.collect('2026-11-02T01:00:00.000Z','unavailable',undefined,'org-two');
  assert.deepEqual(f.observed(),[]);
  assert.deepEqual(f.alerts(),before);
  await f.collect('2026-11-02T02:00:00.000Z',0,undefined,'org-two');
  assert.deepEqual(f.observed(),[]);
  assert.deepEqual(f.alerts(),before);
});

test('a collection without a Kimi rule and an unchanged unavailable bill skip reconciliation',async()=>{
  using noRule = await fixture('global',false);
  await noRule.collect(first,200_000);
  assert.equal(noRule.calls.budgetWrites,0);
  using f = await fixture();
  await f.collect(first,100_000);
  assert.equal(f.calls.budgetWrites,1);
  await f.collect('2026-11-02T01:00:00.000Z','unavailable');
  assert.equal(f.calls.budgetWrites,1);
});

test('the transaction rechecks the payer, receipts, rule, generation and publication clock',async()=>{
  for (const change of ["UPDATE cost_records SET reported_cost='0'",
    "UPDATE moonshot_forecast_payers SET billing_account_key=printf('%064d',2)",
    "UPDATE budget_rules SET revision='second'","UPDATE budget_rules SET threshold='2'",
    "UPDATE connections SET status='paused'",'UPDATE connections SET generation=generation+1']) {
    using f = await fixture();
    f.calls.beforeBudget = ()=>f.sql.exec(change);
    await f.collect(first,100_000);
    assert.equal(f.calls.budgetWrites,1);
    assert.deepEqual([f.observed(),f.alerts(),f.pending()],[[],[],[]],change);
  }
  using f = await fixture();
  await f.collect(first,90_000);
  f.sql.exec("UPDATE cost_records SET reported_cost='1'");
  const times = ['2026-11-02T22:59:59.999Z',second];
  await reconcileMoonshotBudget(f.db,{connectionId:'c',generation:0},f.rule,()=>times.shift()!);
  assert.deepEqual(f.observed(),[['0.9','0.9','2026-11-01T16:00:00.000Z']]);
  assert.deepEqual(f.alerts(),[]);
});

test('the last Shanghai bill can finish the previous month at publication or by later backfill before a newer assessment',async()=>{
  for (const deferred of [false,true]) {
    using f = await fixture();
    for (let day=1;day<30;day++) {
      await f.collect('2026-11-'+String(day).padStart(2,'0')+'T23:00:00.000Z',0,'2026-11-'+String(day).padStart(2,'0'));
    }
    const early = '2026-11-30T22:59:59.999Z';
    await f.collect(early,0);
    assert.deepEqual(f.alerts(),[]);
    const close = deferred ? '2026-12-02T00:00:00.000Z' : '2026-11-30T23:00:00.000Z';
    await f.collect(close,100_000,deferred ? '2026-11-30' : undefined);
    assert.deepEqual(f.observed(),[['1','1','2026-11-30T16:00:00.000Z']]);
    assert.deepEqual(f.alerts(),[['USD','1',null,f.rule.sourceAccountKey]]);
    await f.collect('2026-12-02T01:00:00.000Z',0);
    assert.deepEqual(f.observed(),[['0','0','2026-12-01T16:00:00.000Z']]);
    await f.collect('2026-12-02T02:00:00.000Z',80_000,'2026-11-30');
    assert.deepEqual(f.observed(),[['0','0','2026-12-01T16:00:00.000Z']]);
    assert.deepEqual(f.pending(),[['slack']]);
  }
});

test('a restored bill racing a withdrawal preserves the existing crossing and its observation',async()=>{
  using f = await fixture();
  await f.collect(first,100_000);
  const observed = f.observed();
  const alerts = f.alerts();
  assert.equal(alerts.length,1);
  f.calls.beforeBudget = ()=>f.sql.exec(`UPDATE cost_records SET mapping_version='moonshot/1',
    reported_cost='1',completeness='complete',observed_at='2026-11-02T02:00:00.000Z'`);
  await f.collect('2026-11-02T01:00:00.000Z',null,'2026-11-01');
  assert.deepEqual(f.observed(),observed);
  assert.deepEqual(f.alerts(),alerts);
  assert.deepEqual(f.pending(),[['slack']]);
});

test('a failed derived write leaves the canonical charge committed for the next collection',async t=>{
  using f = await fixture();
  const warning = t.mock.method(console,'warn',()=>{});
  f.calls.beforeBudget = ()=>{throw new Error('derived write unavailable');};
  await f.collect(first,100_000);
  assert.equal(warning.mock.callCount(),1);
  assert.equal(f.sql.prepare('SELECT reported_cost FROM cost_records').get()?.reported_cost,'1');
  assert.equal(f.sql.prepare('SELECT status FROM connections').get()?.status,'connected');
  assert.deepEqual(f.alerts(),[]);
  delete f.calls.beforeBudget;
  await f.collect('2026-11-02T01:00:00.000Z',100_000);
  assert.deepEqual(f.alerts(),[['USD','1',null,f.rule.sourceAccountKey]]);
  assert.deepEqual(f.pending(),[['slack']]);
});
