import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { accountKey, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { openRouterActivityMetric, openRouterActivitySourceRef } from '../src/lib/server/openrouter-activity-evidence.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';

const midnight = (date:string) => date+'T00:00:00.000Z';
const next = (date:string) => new Date(Date.parse(date)+86_400_000).toISOString();
const november = {startAt:midnight('2026-11-01'),endAt:midnight('2026-12-01')};
const asOf = '2026-12-02T00:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const plans:string[][] = [];
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),all:()=>{
      plans.push(sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail)));
      return {results:sql.prepare(query).all(...args)};
    }};
  }
  const db = {prepare} as unknown as D1Database;
  function connect(provider:string,id=provider) {
    sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'paused','2026-01-01',0)")
      .run(id,provider,'private label');
  }
  function openai(date:string,amount:string,observedAt:string,currency='USD',completeness='complete') {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('openai',?,'openai/1','provider_api',?,?,?,?,?, 'openai.daily_cost','daily','account',?,?)`)
      .run(JSON.stringify([date,observedAt,currency]),openaiOrganizationCostRef,currency,midnight(date),next(date),amount,completeness,observedAt);
  }
  function activity(date:string,amount:string,proof:string|null) {
    const start=midnight(date),end=next(date);
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('openrouter',?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)`)
      .run(JSON.stringify([openRouterActivityMetric,'account','USD',start,end]),openRouterActivitySourceRef,start,end,amount,openRouterActivityMetric,end);
    if (proof!==null) sql.prepare('INSERT INTO openrouter_activity_receipts VALUES (?,?,?,?,NULL)').run('openrouter',date,end,proof);
  }
  async function billed(start:string,end:string,amount:string) {
    const resource='organization/org_fixture';
    const payer=await accountKey('vercel','org_fixture');
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,focus_input_version,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('vercel',?,'vercel/2','native_focus','1.3',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(JSON.stringify([vercelBilledMetric,resource,'USD',start,end]),vercelChargeDocs,payer,start,end,start.slice(0,10),amount,vercelBilledMetric,end);
  }
  async function read(window=november,through=asOf) {
    const {loadAdditionalScheduledCostEvidence} = await import('../src/lib/server/scheduled-report-cost-evidence.ts');
    return loadAdditionalScheduledCostEvidence(db,window,through);
  }
  return {sql,plans,connect,openai,activity,billed,read,[Symbol.dispose]:()=>sql.close()};
}

test('an unrelated or empty workspace needs only the inventory read',async () => {
  using f=fixture();
  f.connect('fixture');
  f.connect('anthropic');
  f.connect('oci');
  assert.deepEqual(await f.read(),[]);
  assert.equal(f.plans.length,1);
});

test('OpenAI uses the latest local revision as of generation and requires a mature acquisition',async () => {
  using f=fixture();
  f.connect('openai');
  f.openai('2026-10-31','999',asOf);
  f.openai('2026-11-01','-1.00000000000000002',midnight('2026-11-03'),'EUR');
  f.openai('2026-11-02','70','2026-11-03T23:59:59.999Z');
  f.openai('2026-11-03','2',midnight('2026-11-05'));
  f.openai('2026-11-03','90',asOf,'JPY','partial');
  f.openai('2026-11-04','8',midnight('2026-11-06'));
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('openai','2026-11-04',asOf);
  f.openai('2026-11-30','0',asOf);
  const [at] = await f.read();
  assert.deepEqual(at?.window,{startDate:'2026-11-01',endDate:'2026-12-01',timeZone:'UTC',days:30});
  const money = (row:{date:string;currency:string;amount:string})=>[row.date,row.currency,row.amount];
  assert.deepEqual(at?.evidence?.rows.map(money),[['2026-11-01','EUR','-1.00000000000000002'],['2026-11-30','USD','0']]);
  const [before] = await f.read(november,'2026-12-01T23:59:59.999Z');
  assert.deepEqual(before?.evidence?.rows.map(money),[['2026-11-01','EUR','-1.00000000000000002'],['2026-11-03','USD','2'],['2026-11-04','USD','8']]);
  assert.match(f.plans.flat().join('\n'),/SEARCH m USING INDEX cost_records_openai_charge_days/);
});

test('UTC reports compare the actual instants of report boundaries and acquisitions',async () => {
  using f=fixture();
  f.connect('openai');
  f.openai('2026-11-01','5',midnight('2026-11-03'));
  f.openai('2026-11-02','6',midnight('2026-11-04'));
  f.openai('2026-11-03','7',midnight('2026-11-05'));
  const restoredTime='2026-12-02T00:00:00.000-08:00';
  f.openai('2026-11-03','30',restoredTime,'EUR');
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('openai','2026-11-02',restoredTime);
  const [entry]=await f.read({startAt:'2026-11-01T23:00:00.000-05:00',endAt:'2026-11-03T23:00:00.000-05:00'});
  assert.deepEqual(entry?.window,{startDate:'2026-11-02',endDate:'2026-11-04',timeZone:'UTC',days:2});
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.currency,row.amount]),[
    ['2026-11-02','USD','6'],['2026-11-03','USD','7']
  ]);
  assert.deepEqual(entry?.evidence?.currencies,['USD']);
});

test('OpenAI reports at most 228 decimal characters and keeps an oversized or malformed latest revision uncovered',async () => {
  using f=fixture();
  f.connect('openai');
  const exact='-0.'+'1'.repeat(225);
  f.openai('2026-11-01',exact,asOf);
  f.openai('2026-11-02','4',midnight('2026-11-05'));
  f.openai('2026-11-02',exact+'2',asOf);
  f.openai('2026-11-03','5',midnight('2026-11-05'));
  f.openai('2026-11-03','1e2',asOf);
  const [entry]=await f.read();
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.amount]),[['2026-11-01',exact]]);
});

test('OpenRouter proves credits with matching Activity and ledger amounts over the full month',async () => {
  using f=fixture();
  f.connect('openrouter');
  f.activity('2026-10-01','0','0');
  f.activity('2026-10-02','104',null);
  f.activity('2026-10-03','15','16');
  f.activity('2026-10-04','17','17');
  f.activity('2026-10-31','-0.00000000000000001','-0.00000000000000001');
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,metric_id,grain,scope,completeness,observed_at) VALUES ('openrouter',json_array('openrouter/activity_absence','2026-10-04'),
    'openrouter/activity_absence','provider_api',?,'USD',?,'daily','account','unknown',?)`).run(openRouterActivitySourceRef,openRouterActivityMetric,asOf);
  const [entry] = await f.read({startAt:midnight('2026-10-01'),endAt:midnight('2026-11-01')});
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.amount]),[['2026-10-01','0'],['2026-10-31','-0.00000000000000001']]);
  assert.equal(entry?.window.days,31);
  assert.equal(f.plans.length,2);
  assert.match(f.plans[1]!.join('\n'),/SEARCH r USING PRIMARY KEY/);
  assert.match(f.plans[1]!.join('\n'),/SEARCH m USING INDEX sqlite_autoindex_cost_records_1/);
  assert.match(f.plans[1]!.join('\n'),/SEARCH w USING INDEX sqlite_autoindex_cost_records_1/);
});

test('the native-period close must fall strictly after start and at or before end across both Pacific clock changes',async () => {
  using f=fixture();
  f.connect('vercel');
  for (const [date,endDate,startAt,endAt,amount] of [
    ['2026-03-08','2026-03-09','2026-03-08T08:00:00.000Z','2026-03-09T07:00:00.000Z','0'],
    ['2026-11-01','2026-11-02','2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z','-9.00000000003']
  ] as const) {
    await f.billed(startAt,endAt,amount);
    const [closed] = await f.read({startAt,endAt},endAt);
    assert.deepEqual(closed?.window,{startDate:date,endDate,timeZone:'America/Los_Angeles',days:1});
    assert.deepEqual(closed?.evidence?.rows.map(row=>row.amount),[amount]);
    const [before] = await f.read({startAt,endAt:new Date(Date.parse(endAt)-1).toISOString()});
    assert.equal(before?.window.days,0);
    assert.deepEqual(before?.evidence?.rows ?? [],[]);
    const [after] = await f.read({startAt:endAt,endAt:next(endAt)});
    assert.deepEqual(after?.evidence?.rows ?? [],[]);
  }
  assert.match(f.plans.flat().join('\n'),/vercel_comparison_connection_day/);
});

test('a March report for Phoenix includes 32 Pacific days from February 28 through March 31',async () => {
  using f=fixture();
  f.connect('vercel');
  const startAt='2026-03-01T07:00:00.000Z',endAt='2026-04-01T07:00:00.000Z';
  await f.billed('2026-02-28T08:00:00.000Z','2026-03-01T08:00:00.000Z','0');
  await f.billed('2026-03-31T07:00:00.000Z',endAt,'4');
  const [entry]=await f.read({startAt,endAt},endAt);
  assert.deepEqual(entry?.window,{startDate:'2026-02-28',endDate:'2026-04-01',timeZone:'America/Los_Angeles',days:32});
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.amount]),[['2026-02-28','0'],['2026-03-31','4']]);
});

test('ambiguous accounts, a failed provider reader, and out-of-cadence ranges cannot produce an amount',async () => {
  using f=fixture();
  f.connect('openai');
  f.openai('2026-11-01','5',asOf);
  f.connect('openai','second');
  f.connect('openrouter');
  f.connect('vercel');
  f.sql.exec('DROP TABLE openrouter_activity_receipts');
  const found=await f.read();
  assert.deepEqual(found.map(entry=>[entry.provider,entry.evidence?.state ?? null]),[
    ['openai','ambiguous_scope'],['openrouter',null],['vercel','ready']
  ]);
  assert.deepEqual(found.map(entry=>entry.evidence?.rows ?? []),[[],[],[]]);
  const before=f.plans.length;
  const oversized=await f.read({startAt:midnight('2026-01-01'),endAt:asOf});
  assert.ok(oversized.every(entry=>entry.evidence===null));
  assert.equal(f.plans.length-before,1);
});
