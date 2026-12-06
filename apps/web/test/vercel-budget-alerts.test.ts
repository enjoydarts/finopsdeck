import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { reconcileVercelBudget } from '../src/lib/server/vercel-budget-alerts.ts';
import { runCollection } from '../src/lib/server/collector.ts';

const first = '2026-11-02T12:00:00.000Z';
const second = '2026-11-03T12:00:00.000Z';
const later = '2026-11-03T14:00:00.000Z';

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.limits.exprDepth = 100;
  const key = createToken();
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('v','vercel','Organization','connected','2026-10-31',0);
    INSERT INTO admin VALUES (1,'hash','https://example.test','en','UTC','USD','2026-10-31');
    INSERT INTO notification_channels(kind,revision,enabled,encrypted) VALUES ('slack','channel',1,'test');`);
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run('v',await encryptCredentials(key,'v',
    {apiKey:'fixture',organizationId:'org_example'}));
  const calls:{postCommit:number;beforeDerivedWrite:(()=>void)|null} = {postCommit:0,beforeDerivedWrite:null};
  let sourceCommitted = false;
  function statement(query:string,values:SQLInputValue[] = []) {
    const stmt = sql.prepare(query);
    return {bind:(...args:SQLInputValue[])=>statement(query,args),run:()=>({meta:stmt.run(...values)}),
      all:()=>({results:stmt.all(...values)}),first:()=>stmt.get(...values) ?? null,
      execute:()=>stmt.columns().length ? {results:stmt.all(...values)} : {meta:stmt.run(...values)}};
  }
  const db = {prepare(query:string) {
    if (sourceCommitted) calls.postCommit++;
    return statement(query);
  },batch(stmts:ReturnType<typeof statement>[]) {
    if (sourceCommitted) calls.beforeDerivedWrite?.();
    sql.exec('BEGIN');
    try {
      const result = stmts.map(stmt=>stmt.execute());
      sql.exec('COMMIT');
      sourceCommitted = true;
      return result;
    } catch (cause) {sql.exec('ROLLBACK'); throw cause;}
  }} as unknown as D1Database;
  const rule = () => sql.exec(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('v','account','vercel.daily_billed_cost','USD',
      'account','daily','100',1,'original')`);
  async function collect(at:string,billed:string|null,historyDate?:string,captureClock?:()=>string) {
    const leaseToken = crypto.randomUUID();
    sql.prepare('UPDATE connections SET lease_token=?,lease_until=?,processing_until=NULL WHERE id=\'v\'')
      .run(leaseToken,Date.now()+60_000);
    if (historyDate) sql.prepare(`INSERT OR REPLACE INTO connection_backfills(connection_id,next_date,end_date,status)
      VALUES ('v',?,?,'pending')`).run(historyDate,historyDate);
    sourceCommitted = false;
    calls.postCommit = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async input => {
      const {searchParams} = new URL(String(input));
      return new Response(billed === null ? '' : JSON.stringify({BillingAccountId:'org_example',BillingCurrency:'USD',
        ChargePeriodStart:searchParams.get('from'),ChargePeriodEnd:searchParams.get('to'),BilledCost:billed,
        EffectiveCost:'123456',ChargeCategory:billed.startsWith('-') ? 'Credit' : 'Usage',ChargeClass:null}),
        {headers:{'Content-Type':'application/jsonl'}});
    };
    try {
      await runCollection({DB:db,DATA_ENCRYPTION_KEY_V1:key} as Env,
        {connectionId:'v',generation:0,leaseToken,observedAt:at,historyDate},()=>sourceCommitted && captureClock ? captureClock() : at);
    } finally {globalThis.fetch = original;}
    assert.ok(sql.prepare('SELECT 1 FROM cost_records LIMIT 1').get(),
      JSON.stringify(sql.prepare("SELECT status,last_error FROM connections WHERE id='v'").get()));
  }
  const read = (query:string) => sql.prepare(query).all().map(Object.values);
  const observations = () => read('SELECT amount,point_value,point_period_start,point_period_end FROM budget_observations');
  const alerts = () => read("SELECT amount,resolved_at FROM threshold_alerts WHERE kind='budget_threshold' ORDER BY created_at,id");
  const pending = () => read("SELECT channel FROM notification_outbox WHERE state='pending' AND threshold_alert_id IS NOT NULL");
  return {sql,db,calls,rule,collect,observations,alerts,pending,[Symbol.dispose]:()=>sql.close()};
}

test('snapshot and late Pacific history reconcile one signed native-dollar threshold crossing per period',async()=>{
  using f = await fixture();
  f.rule();
  await f.collect(first,'98');
  assert.deepEqual(f.observations(),[['98','98','2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z']]);
  assert.deepEqual(f.alerts(),[]);
  await f.collect(second,'2.000000000000000001');
  await f.collect(second,'2.000000000000000001');
  assert.deepEqual(f.alerts(),[['100.000000000000000001',null]]);
  assert.deepEqual(f.pending(),[['slack']]);
  await f.collect(later,'93','2026-11-01');
  assert.deepEqual(f.alerts(),[['95.000000000000000001',null]]);
  await f.collect('2026-11-03T15:00:00.000Z','-3','2026-11-02');
  assert.deepEqual(f.alerts(),[['90','2026-11-03T15:00:00.000Z']]);
  assert.deepEqual(f.pending(),[]);
  await f.collect('2026-11-03T16:00:00.000Z','9','2026-11-02');
  assert.equal(f.observations()[0]?.[0],'102');
  assert.deepEqual(f.alerts(),[['90','2026-11-03T15:00:00.000Z']]);
  assert.deepEqual(f.pending(),[]);
});

test('a missing earlier Pacific day leaves a high amount unassessed until an explicit history receipt completes the month',async()=>{
  using f = await fixture();
  f.rule();
  await f.collect(second,'107');
  assert.deepEqual([f.observations(),f.alerts(),f.pending()],[[],[],[]]);
  await f.collect(later,'-7','2026-11-01');
  assert.deepEqual(f.alerts(),[['100',null]]);
  await f.collect('2026-11-03T16:00:00.000Z',null,'2026-11-01');
  assert.deepEqual(f.observations(),[]);
  assert.deepEqual(f.alerts(),[['100',null]]);
});

test('an unsaved Vercel rule performs no budget work after the ledger commit',async()=>{
  using f = await fixture();
  await f.collect(first,'200');
  assert.equal(f.calls.postCommit,0);
  assert.deepEqual([f.observations(),f.alerts(),f.pending()],[[],[],[]]);
});

test('changed rule, connection generation, or future receipt prevents a stale write after the evidence read',async()=>{
  for (const update of [
    "UPDATE budget_rules SET revision='next'",
    'UPDATE connections SET generation=generation+1',
    "UPDATE connections SET status='paused'",
    "UPDATE cost_records SET billed_cost='1',observed_at='2026-11-04T12:00:00.000Z' WHERE mapping_version='vercel/2'"
  ]) {
    using f = await fixture();
    f.rule();
    let raced = false;
    f.calls.beforeDerivedWrite = () => {raced = true; f.sql.exec(update);};
    await f.collect(first,'200');
    assert.equal(raced,true);
    assert.deepEqual([f.observations(),f.alerts(),f.pending()],[[],[],[]]);
  }
});

test('a delayed reconciliation spanning Pacific midnight cannot publish the prior closed-day set',async()=>{
  using f = await fixture();
  f.rule();
  await f.collect(first,'200');
  const before = f.observations();
  f.sql.exec(`UPDATE cost_records SET billed_cost='500',observed_at='2026-11-03T07:59:59.000Z'
    WHERE mapping_version='vercel/2'`);
  const clocks = ['2026-11-03T07:59:59.999Z','2026-11-03T08:00:00.000Z'];
  await reconcileVercelBudget(f.db,{connectionId:'v',generation:0},{revision:'original',threshold:'100'},()=>clocks.shift()!);
  assert.deepEqual(f.observations(),before);
  assert.deepEqual(f.alerts(),[['200',null]]);
});

test('a durable receipt survives a derived write failure and the next collection retries the threshold',async t=>{
  using f = await fixture();
  f.rule();
  const warning = t.mock.method(console,'warn',()=>{});
  f.calls.beforeDerivedWrite = () => {throw new Error('simulated budget write failure');};
  await f.collect(first,'100');
  assert.deepEqual(f.observations(),[]);
  assert.deepEqual(f.alerts(),[]);
  assert.equal(warning.mock.callCount(),1);
  assert.deepEqual(f.sql.prepare('SELECT status,last_error FROM connections').all().map(Object.values),[['connected',null]]);
  assert.deepEqual(f.sql.prepare('SELECT billed_cost FROM cost_records').all().map(Object.values),[['100']]);
  f.calls.beforeDerivedWrite = null;
  await f.collect(first,'100');
  assert.deepEqual(f.alerts(),[['100',null]]);
  assert.deepEqual(f.pending(),[['slack']]);
  await f.collect('2026-11-02T14:00:00.000Z','95');
  assert.deepEqual(f.alerts(),[['95','2026-11-02T14:00:00.000Z']]);
  assert.deepEqual(f.pending(),[]);
});

test('a concurrent restoration blocks a stale negative cache invalidation or alert recovery',async()=>{
  using f = await fixture();
  f.rule();
  await f.collect(first,'100');
  f.calls.beforeDerivedWrite = () => {
    f.sql.prepare("UPDATE cost_records SET observed_at=? WHERE mapping_version='vercel/2'")
      .run('2026-11-02T15:00:00.000Z');
  };
  await f.collect('2026-11-02T14:00:00.000Z',null);
  assert.equal(f.observations()[0]?.[0],'100');
  assert.deepEqual(f.alerts(),[['100',null]]);
  assert.deepEqual(f.pending(),[['slack']]);
});

test('a replay for an older Pacific month preserves the later assessment and threshold history',async()=>{
  using f = await fixture();
  f.rule();
  await f.collect(first,'110');
  f.sql.exec("UPDATE notification_outbox SET state='sent' WHERE threshold_alert_id IS NOT NULL");
  await f.collect('2026-12-02T12:00:00.000Z','120');
  const history = [['110','2026-12-02T12:00:00.000Z'],['120',null]];
  assert.deepEqual(f.alerts(),history);
  await f.collect('2026-11-02T13:00:00.000Z','200');
  assert.deepEqual(f.observations(),[['120','120','2026-12-01T08:00:00.000Z','2026-12-02T08:00:00.000Z']]);
  assert.deepEqual(f.alerts(),history);
  assert.deepEqual(f.pending(),[['slack']]);
});

test('the final Pacific date can cross its own monthly budget and keep its pending delivery across rollover',async()=>{
  using f = await fixture();
  f.rule();
  for (let day=1;day<=29;day++) {
    await f.collect('2026-11-'+String(day+1).padStart(2,'0')+'T12:00:00.000Z','3');
  }
  assert.equal(f.observations()[0]?.[0],'87');
  assert.deepEqual(f.alerts(),[]);
  const closed = '2026-12-01T08:00:00.000Z';
  await f.collect(closed,'13');
  await f.collect('2026-12-01T15:00:00.000Z','13','2026-11-30');
  assert.deepEqual(f.observations(),[['100','13','2026-11-30T08:00:00.000Z',closed]]);
  const alert = f.sql.prepare('SELECT period_start,period_end,amount,created_at,resolved_at FROM threshold_alerts').all().map(Object.values);
  assert.deepEqual(alert,[['2026-11-01T07:00:00.000Z',closed,'100',closed,null]]);
  await f.collect('2026-12-02T12:00:00.000Z','4');
  assert.deepEqual(f.observations(),[['4','4',closed,'2026-12-02T08:00:00.000Z']]);
  assert.deepEqual(f.alerts(),[['100',null]]);
  assert.deepEqual(f.pending(),[['slack']]);
});

const sampleTime='2026-11-04T12:00:00.000Z';
const revisedTime='2026-11-04T15:00:00.000Z';

test('regular collection issues the first prospective daily and month-end estimates once for a Pacific date',async()=>{
  using f=await fixture();
  await f.collect(first,'0');
  await f.collect(second,'0.000000000000000003');
  await f.collect(sampleTime,'0','2026-11-03');
  const samples=()=>f.sql.prepare(`SELECT period_start,forecast_date,captured_at,observed_days,daily_amount,
    month_end_amount,model_version FROM vercel_forecast_samples`).all().map(Object.values);
  assert.deepEqual(samples(),[]);
  await f.collect(sampleTime,'0');
  const expected=[['2026-11-01','2026-11-04',sampleTime,3,'0.000000000000000001','0.00000000000000003',1]];
  assert.deepEqual(samples(),expected);
  await f.collect(revisedTime,'99');
  await f.collect(revisedTime,'300','2026-11-01');
  assert.deepEqual(samples(),expected);
});

test('a signed or missing training day withholds both estimates until a subsequent eligible regular receipt',async()=>{
  using f=await fixture();
  await f.collect(first,'-1');
  await f.collect(second,'100');
  await f.collect(sampleTime,'0');
  const values=()=>f.sql.prepare('SELECT daily_amount FROM vercel_forecast_samples').all().map(Object.values);
  assert.deepEqual(values(),[]);
  await f.collect(revisedTime,null,'2026-11-01');
  await f.collect(revisedTime,'0');
  assert.deepEqual(values(),[]);
  const restored='2026-11-04T16:00:00.000Z';
  await f.collect(restored,'0','2026-11-01');
  await f.collect(restored,'0','2026-11-02');
  assert.deepEqual(values(),[]);
  await f.collect(restored,'0');
  assert.deepEqual(values(),[['0']]);
});

test('a midnight, newer receipt, conflicting peer, or changed generation at commit cannot create a historical forecast',async()=>{
  for (const update of [
    'UPDATE connections SET generation=generation+1',
    "UPDATE connections SET status='paused'",
    "UPDATE cost_records SET billed_cost='9' WHERE reported_date='2026-11-01'",
    "UPDATE cost_records SET observed_at='2026-11-04T18:00:00.000Z' WHERE reported_date='2026-11-01'",
    `INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('peer','vercel','Peer','connected','2026-01-01',0);
     INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,focus_input_version,
       billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
     SELECT 'peer',source_record_key,mapping_version,source_type,source_ref,focus_input_version,billing_account_key,billing_currency,
       charge_period_start,charge_period_end,reported_date,'7',metric_id,grain,scope,completeness,'2026-11-04T12:00:00.000Z'
       FROM cost_records WHERE reported_date='2026-11-01'`,
    ''
  ]) {
    using f=await fixture();
    await f.collect(first,'1');
    await f.collect(second,'2');
    let raced=false;
    f.calls.beforeDerivedWrite=()=>{raced=true;if (update) f.sql.exec(update);};
    const clocks=[sampleTime,update ? sampleTime : '2026-11-05T08:00:00.000Z'];
    await f.collect(sampleTime,'3',undefined,()=>clocks.shift()!);
    assert.deepEqual(f.sql.prepare('SELECT forecast_date FROM vercel_forecast_samples').all(),[],update);
    assert.ok(raced);
  }
});

test('an issued estimate expires samples older than the previous Pacific month only for its own connection',async()=>{
  using f=await fixture();
  f.sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('peer','vercel','Peer','connected','2026-01-01',0)`);
  const seed=f.sql.prepare(`INSERT INTO vercel_forecast_samples(connection_id,period_start,forecast_date,captured_at,
    observed_days,daily_amount,month_end_amount,billing_account_key,model_version) VALUES (?,?,?,?,3,'0','0',?,1)`);
  for (const [id,month] of [['v','09'],['v','10'],['peer','09']]) {
    seed.run(id!,`2026-${month}-01`,`2026-${month}-04`,`2026-${month}-04T12:00:00.000Z`,'a'.repeat(64));
  }
  await f.collect(first,'0');
  await f.collect(second,'0');
  await f.collect(sampleTime,'0');
  assert.deepEqual(f.sql.prepare('SELECT connection_id,forecast_date FROM vercel_forecast_samples ORDER BY 1,2').all().map(Object.values),
    [['peer','2026-09-04'],['v','2026-10-04'],['v','2026-11-04']]);
});

test('a concurrent first writer wins even when another eligible capture already read the evidence',async()=>{
  using f=await fixture();
  await f.collect(first,'1');
  await f.collect(second,'2');
  f.calls.beforeDerivedWrite=()=>f.sql.exec(`INSERT INTO vercel_forecast_samples
    (connection_id,period_start,forecast_date,billing_account_key,captured_at,observed_days,daily_amount,month_end_amount,model_version)
    SELECT 'v','2026-11-01','2026-11-04',billing_account_key,'2026-11-04T12:00:00.123Z',3,'2','60',1
    FROM cost_records WHERE reported_date='2026-11-03'`);
  const clocks=[sampleTime,'2026-11-04T12:00:00.456Z'];
  await f.collect(sampleTime,'3',undefined,()=>clocks.shift()!);
  assert.deepEqual(f.sql.prepare('SELECT captured_at,daily_amount FROM vercel_forecast_samples').all().map(Object.values),
    [['2026-11-04T12:00:00.123Z','2']]);
});

test('an old collection, a future receipt, or a second payer cannot issue a sample for the current date',async()=>{
  using f=await fixture();
  await f.collect(first,'1');
  await f.collect(second,'2');
  await f.collect(sampleTime,'3',undefined,()=>'2026-11-05T10:00:00.000Z');
  await f.collect(revisedTime,'3',undefined,()=>sampleTime);
  const samples=()=>f.sql.prepare('SELECT forecast_date FROM vercel_forecast_samples').all();
  assert.deepEqual(samples(),[]);
  f.sql.exec("DELETE FROM vercel_daily_charge_provenance WHERE source_record_key IN (SELECT source_record_key FROM cost_records WHERE reported_date='2026-11-01')");
  f.sql.prepare(`UPDATE cost_records SET billing_account_key=?,
    source_record_key=json_set(source_record_key,'$[1]','organization/org_other')
    WHERE reported_date='2026-11-01'`).run(await accountKey('vercel','org_other'));
  await f.collect(revisedTime,'3');
  assert.deepEqual(samples(),[]);
});
