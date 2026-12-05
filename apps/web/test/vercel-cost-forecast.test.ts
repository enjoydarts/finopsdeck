import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCurrentForecasts } from '../src/lib/server/forecasts.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  let queries = 0;
  const db = {prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({all:()=>{
    queries++;
    return {results:sql.prepare(query).all(...args)};
  }})})} as unknown as D1Database;
  function connect(id:string) {
    sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'vercel',?,'paused','2024-01-01',0)").run(id,id);
  }
  async function charge(date:string,amount:string,resource='team/team_fixture',observed?:string) {
    const {periodStart,periodEnd} = pacificDay(date);
    const payer = await accountKey('vercel',resource.startsWith('team/') ? resource : resource.slice('organization/'.length));
    const metric = 'vercel.daily_billed_cost';
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,
      metric_id,grain,scope,completeness,observed_at) VALUES ('one',?,'vercel/2','native_focus',
      'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges','1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(JSON.stringify([metric,resource,'USD',periodStart,periodEnd]),payer,periodStart,periodEnd,date,amount,metric,observed ?? periodEnd);
  }
  function read(at:string,vercelConnectionId?:string|null) {
    return loadCurrentForecasts(db,{now:new Date(at),ociConnectionId:null,openaiConnectionId:null,cloudflareConnectionId:null,
      moonshotConnectionId:null,githubConnectionId:null,openrouterConnectionId:null,vercelConnectionId});
  }
  connect('one');
  return {sql,charge,connect,read,get queries(){return queries;},[Symbol.dispose]:()=>sql.close()};
}

test('Vercel projects explicit USD charges across Pacific fall-back and applies the Pacific month rollover', async ()=>{
  using f = fixture();
  await f.charge('2026-11-01','0');
  await f.charge('2026-11-02','0.00000000000000003');
  await f.charge('2026-11-03','0');
  const early = await f.read('2026-11-02T07:59:59.999Z');
  assert.equal(early.vercelCoverage?.state,'waiting_for_period');
  const report = await f.read('2026-11-04T08:00:00.000Z');
  assert.equal(f.queries,4);
  assert.deepEqual(report.vercelCoverage,{state:'ready',connection:{id:'one',label:'one'},expectedThrough:'2026-11-04',
    reportingPeriod:{periodStart:'2026-11-01',periodEnd:'2026-12-01',timeZone:'America/Los_Angeles'},
    missingDates:[],adjustmentDates:[],unavailableCurrencies:[]});
  const [row] = report.rows;
  assert.equal(row?.method,'pacific_daily_billed_cost_run_rate');
  assert.deepEqual(row?.forecast,{amount:'0.0000000000000003',currency:'USD'});
  assert.deepEqual(row?.reportingPeriod,report.vercelCoverage.reportingPeriod);
  assert.equal(row?.observedThrough,'2026-11-04');
  assert.equal((await f.read('2026-12-01T07:59:59.999Z')).vercelCoverage.reportingPeriod.periodStart,'2026-11-01');
  assert.equal((await f.read('2026-12-01T08:00:00.000Z')).vercelCoverage.state,'waiting_for_period');
});

test('Vercel reports signed adjustments and gaps and isolates the selected billing scope', async ()=>{
  using f = fixture();
  const at = '2026-03-09T07:00:00.000Z';
  const org = 'organization/org_fixture';
  f.connect('two');
  assert.equal((await f.read(at)).vercelCoverage?.state,'ambiguous_scope');
  const before = f.queries;
  assert.equal((await f.read(at,null)).vercelCoverage.state,'no_connection');
  assert.equal(f.queries-before,1);
  for (const date of ['01','02','03','04','05','06','08']) await f.charge('2026-03-'+date,'1',org);
  const gap = await f.read(at,'one');
  assert.deepEqual(gap.vercelCoverage.missingDates,['2026-03-07']);
  assert.equal(gap.rows[0]?.observedDays,7);
  assert.equal(gap.rows[0]?.reason,'incomplete_history');
  await f.charge('2026-03-07','-0.1',org);
  const adjusted = await f.read(at,'one');
  assert.deepEqual(adjusted.vercelCoverage.adjustmentDates,['2026-03-07']);
  assert.deepEqual(adjusted.vercelCoverage.missingDates,[]);
  const [row] = adjusted.rows;
  assert.deepEqual([row?.forecast,row?.scenarioRange,row?.backtest,row?.reason],[null,null,null,'adjustments_present']);
  f.sql.exec("UPDATE cost_records SET focus_input_version='1.2'");
  const unavailable = await f.read(at,'one');
  assert.equal(unavailable.vercelCoverage.state,'unavailable');
  assert.equal(unavailable.vercelCoverage.missingDates.length,8);
  assert.deepEqual(unavailable.rows,[]);
});

test('future revisions leave gaps until observed and current zero bills do not prove historical backtests', async ()=>{
  using f = fixture();
  for (const date of ['01','02','03']) await f.charge('2024-02-'+date,'0');
  await f.charge('2024-02-04','0','team/team_fixture','2024-02-05T09:00:00.000Z');
  const before = await f.read('2024-02-05T08:59:59.999Z');
  assert.deepEqual(before.vercelCoverage.missingDates,['2024-02-04']);
  assert.equal(before.rows[0]?.forecast,null);
  const now = await f.read('2024-02-05T09:00:00.000Z');
  const zero = {amount:'0',currency:'USD'};
  const [row] = now.rows;
  assert.deepEqual(row?.forecast,zero);
  assert.deepEqual(row?.scenarioRange,{low:zero,high:zero});
  assert.equal(row?.backtest,null);
  assert.equal(row?.lastObservedAt,'2024-02-05T09:00:00.000Z');
});
