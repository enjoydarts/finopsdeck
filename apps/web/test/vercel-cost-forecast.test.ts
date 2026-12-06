import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCurrentForecasts } from '../src/lib/server/forecasts.ts';
import { vercelBilledMetric, vercelChargeDocs, vercelTeamScopeChangeVersion } from '../src/lib/server/vercel-billing-coverage.ts';
import { loadScopedVercelCostForecast } from '../src/lib/server/vercel-cost-forecast.ts';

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
  async function charge(date:string,amount:string,resource='team/team_fixture',observed?:string,connection='one') {
    const {periodStart,periodEnd} = pacificDay(date);
    const payer = await accountKey('vercel',resource.startsWith('team/') ? resource : resource.slice('organization/'.length));
    const metric = 'vercel.daily_billed_cost';
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,
      metric_id,grain,scope,completeness,observed_at) VALUES (?,?,'vercel/2','native_focus',
      'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges','1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(connection,JSON.stringify([metric,resource,'USD',periodStart,periodEnd]),payer,periodStart,periodEnd,date,amount,metric,observed ?? periodEnd);
  }
  async function sample(date:string,dailyAmount:string,monthEndAmount:string,
    {payer='team/team_fixture',capturedAt=pacificDay(date).periodStart,connection='one'}={}) {
    const periodStart = date.slice(0,7) + '-01';
    const observedDays = Number(date.slice(-2)) - 1;
    sql.prepare(`INSERT INTO vercel_forecast_samples(connection_id,forecast_date,period_start,billing_account_key,captured_at,
      observed_days,daily_amount,month_end_amount,model_version) VALUES(?,?,?,?,?,?,?,?,1)`)
      .run(connection,date,periodStart,await accountKey('vercel',payer),capturedAt,observedDays,dailyAmount,monthEndAmount);
  }
  async function marker(date:string,at:string,{connection='one',version=vercelTeamScopeChangeVersion,
    account='team/team_fixture'}={}) {
    const {periodStart,periodEnd} = pacificDay(date);
    const payerKey = await accountKey('vercel',account);
    const sourceKey = JSON.stringify([version,payerKey,periodStart,at]);
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
      .run(connection,sourceKey,version,vercelChargeDocs,payerKey,periodStart,periodEnd,'team/team_fixture',vercelBilledMetric,at);
  }
  function read(at:string,vercelConnectionId?:string|null) {
    return loadCurrentForecasts(db,{now:new Date(at),anthropicConnectionId:null,ociConnectionId:null,openaiConnectionId:null,cloudflareConnectionId:null,
      moonshotConnectionId:null,githubConnectionId:null,openrouterConnectionId:null,vercelConnectionId});
  }
  function readScoped(at:string,connectionId='one') {
    return loadScopedVercelCostForecast(db,new Date(at),connectionId);
  }
  connect('one');
  return {sql,charge,sample,marker,connect,read,readScoped,get queries(){return queries;},[Symbol.dispose]:()=>sql.close()};
}

const usd = (amount:string) => ({amount,currency:'USD'});

test('scoped Pacific forecast uses accepted billed costs for its subtotal and remaining projection',async()=>{
  using f = fixture();
  f.connect('two');
  const payer = 'organization/org_fixture';
  await f.charge('2026-11-01','0',payer); // 25-hour civil day with explicit zero.
  await f.charge('2026-11-02','2',payer);
  await f.charge('2026-11-03','4',payer,'2026-11-04T10:00:00.000Z');
  await f.charge('2026-11-02','99','organization/org_other',undefined,'two');

  const delayed = await f.readScoped('2026-11-04T09:59:59.999Z');
  assert.deepEqual(delayed.coverage.missingDates,['2026-11-03']);
  assert.deepEqual(delayed.rows[0]?.observedSubtotal,usd('2'));
  assert.equal(delayed.rows[0]?.estimatedRemainder,null);

  const complete = await f.readScoped('2026-11-04T10:00:00.000Z');
  assert.deepEqual(complete.reportingPeriod,{timeZone:'America/Los_Angeles',periodStart:'2026-11-01',periodEnd:'2026-12-01'});
  assert.deepEqual(complete.coverage.missingDates,[]);
  const [row] = complete.rows;
  assert.equal(row?.connectionId,'one');
  assert.equal(row?.observedDays,3);
  assert.equal(row?.modelObservedThrough,'2026-11-04');
  assert.deepEqual(row?.observedSubtotal,usd('6'));
  assert.deepEqual(row?.estimatedRemainder,usd('54'));
  assert.deepEqual(row?.forecast,usd('60'));

  const legacy = await f.read('2026-11-04T10:00:00.000Z','one');
  assert.ok(legacy.rows[0]);
  assert.equal('observedSubtotal' in legacy.rows[0],false);
});

test('scoped Vercel subtotal reflects signed corrections and excludes disputed or withdrawn days',async()=>{
  using f = fixture();
  const at = '2026-03-09T09:00:00.000Z';
  const payer = 'team/team_fixture';
  for (let day=1;day<=8;day++) await f.charge(`2026-03-0${day}`,'2');
  const revise = f.sql.prepare('UPDATE cost_records SET billed_cost=?,observed_at=? WHERE reported_date=?');
  revise.run('-0.5','2026-03-09T08:00:00.000Z','2026-03-08'); // 23-hour civil day.
  const adjusted = await f.readScoped(at);
  assert.deepEqual(adjusted.coverage.adjustmentDates,['2026-03-08']);
  assert.equal(adjusted.rows[0]?.reason,'adjustments_present');
  assert.deepEqual(adjusted.rows[0]?.observedSubtotal,usd('13.5'));
  assert.equal(adjusted.rows[0]?.forecast,null);
  assert.equal(adjusted.rows[0]?.estimatedRemainder,null);

  f.connect('two');
  await f.charge('2026-03-08','9',payer,at,'two');
  const conflict = await f.readScoped(at);
  assert.deepEqual(conflict.coverage.missingDates,['2026-03-08']);
  assert.deepEqual(conflict.rows[0]?.observedSubtotal,usd('14'));
  assert.equal(conflict.rows[0]?.reason,'incomplete_history');
  assert.equal(conflict.rows[0]?.estimatedRemainder,null);

  await f.marker('2026-03-06',at,{connection:'two',version:'vercel/empty-report'});
  const withdrawn = await f.readScoped(at);
  assert.deepEqual(withdrawn.coverage.missingDates,['2026-03-06','2026-03-08']);
  assert.deepEqual(withdrawn.rows[0]?.observedSubtotal,usd('12'));
});

test('Vercel projects explicit USD charges across Pacific fall-back and applies the Pacific month rollover', async ()=>{
  using f = fixture();
  await f.charge('2026-11-01','0');
  await f.charge('2026-11-02','0.00000000000000003');
  await f.charge('2026-11-03','0');
  const early = await f.read('2026-11-02T07:59:59.999Z');
  assert.equal(early.vercelCoverage?.state,'waiting_for_period');
  const report = await f.read('2026-11-04T08:00:00.000Z');
  assert.equal(f.queries,6);
  assert.deepEqual(report.vercelCoverage,{state:'ready',connection:{id:'one',label:'one'},expectedThrough:'2026-11-04',
    reportingPeriod:{periodStart:'2026-11-01',periodEnd:'2026-12-01',timeZone:'America/Los_Angeles'},
    missingDates:[],adjustmentDates:[],unavailableCurrencies:[],lastMonthBacktest:null});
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

test('daily error uses saved predictions and current verified signed outcomes in exact USD', async ()=>{
  using f = fixture();
  const now = '2026-11-09T08:00:00.000Z';
  for (const [day,amount] of [['01','1'],['02','2'],['03','3'],['04','5'],['05','0'],['06','-1'],['08','4']]) {
    await f.charge('2026-11-' + day,amount);
  }
  // The revised first day belongs to the live model. It cannot replace the saved predictions.
  f.sql.exec("UPDATE cost_records SET billed_cost='9',observed_at='2026-11-08T09:00:00.000Z' WHERE reported_date='2026-11-01'");
  await f.sample('2026-11-04','2','60');
  await f.sample('2026-11-05','0.000000000000000003','0.00000000000000009');
  await f.sample('2026-11-06','1','30');
  await f.sample('2026-11-07','1','30');
  await f.sample('2026-11-08','1','30',{payer:'team/team_other'});
  const report = await f.read(now);
  assert.deepEqual(report.rows[0]?.backtest,{scoredDays:3,meanAbsoluteError:usd('1.666666666666666668')});
  assert.equal(report.rows[0]?.reason,'adjustments_present');
  assert.equal(report.rows[0]?.forecast,null);
  assert.deepEqual(report.vercelCoverage.missingDates,['2026-11-07']);
  assert.deepEqual(report.vercelCoverage.adjustmentDates,['2026-11-06']);
  f.sql.exec("UPDATE cost_records SET billed_cost='4',observed_at='2026-11-08T09:00:00.000Z' WHERE reported_date='2026-11-04'");
  assert.deepEqual((await f.read(now)).rows[0]?.backtest,{scoredDays:3,meanAbsoluteError:usd('1.333333333333333334')});
});

test('daily scoring only accepts a prediction saved within the requested 23-hour Pacific day', async ()=>{
  using f = fixture();
  const now = '2026-03-09T08:00:00.000Z';
  await f.charge('2026-03-08','2');
  await f.sample('2026-03-08','1','31',{capturedAt:'2026-03-08T07:59:59.999Z'});
  assert.equal((await f.read(now)).rows[0]?.backtest,null);
  const setCapture = f.sql.prepare("UPDATE vercel_forecast_samples SET captured_at=? WHERE forecast_date='2026-03-08'");
  setCapture.run('2026-03-09T07:00:00.000Z');
  assert.equal((await f.read(now)).rows[0]?.backtest,null);
  setCapture.run('2026-03-09T06:59:59.999Z');
  assert.deepEqual((await f.read(now)).rows[0]?.backtest,{scoredDays:1,meanAbsoluteError:usd('1')});
});

test('daily scoring preserves predictions that combine a large whole amount with a high-scale fraction', async ()=>{
  using f = fixture();
  await f.charge('2026-11-01','9'.repeat(128));
  await f.charge('2026-11-02','0.' + '0'.repeat(125) + '1');
  for (let day = 3; day <= 17; day++) await f.charge('2026-11-' + String(day).padStart(2,'0'),'0');
  const dailyAmount = '624' + '9'.repeat(124) + '.9375' + '0'.repeat(123) + '625';
  const monthEndAmount = '1874' + '9'.repeat(124) + '8.125' + '0'.repeat(122) + '1875';
  await f.sample('2026-11-17',dailyAmount,monthEndAmount);
  const report = await f.read('2026-11-18T08:00:00.000Z');
  assert.deepEqual(report.rows[0]?.backtest,{scoredDays:1,meanAbsoluteError:usd(dailyAmount)});
});

test('seven-day month-end error uses all prior Pacific days with signed amounts and works before a current bill closes', async ()=>{
  using f = fixture();
  const now = '2026-12-01T08:00:00.000Z';
  await f.sample('2026-11-23','1','999'); // Eight reporting dates were left.
  const issuedAt = '2026-11-24T23:00:00.000Z';
  await f.sample('2026-11-24','1','30',{capturedAt:issuedAt});
  await f.sample('2026-11-25','1','888'); // Six reporting dates were left.
  for (let day = 1; day <= 30; day++) {
    await f.charge('2026-11-' + String(day).padStart(2,'0'),day===1 ? '0' : day===30 ? '-1.25' : '1');
  }
  const report = await f.read(now);
  assert.equal(report.vercelCoverage.state,'waiting_for_period');
  assert.deepEqual(report.rows,[]);
  assert.deepEqual(report.vercelCoverage.lastMonthBacktest,{
    reportingPeriod:{timeZone:'America/Los_Angeles',periodStart:'2026-11-01',periodEnd:'2026-12-01'},
    forecastDate:'2026-11-24',issuedAt,remainingDays:7,forecast:usd('30'),actual:usd('26.75'),absoluteError:usd('3.25')
  });
  const scoped = await f.readScoped(now);
  assert.equal(scoped.coverage.state,'waiting_for_period');
  assert.equal(scoped.reportingPeriod.periodStart,'2026-12-01');
  assert.deepEqual(scoped.rows,[]);
  assert.deepEqual(scoped.coverage.lastMonthBacktest,report.vercelCoverage.lastMonthBacktest);
  assert.ok(!JSON.stringify(report).includes(await accountKey('vercel','team/team_fixture')));
  f.sql.exec("UPDATE cost_records SET billed_cost='-2',observed_at='2026-12-01T08:05:00.000Z' WHERE reported_date='2026-11-30'");
  const revision = await f.read('2026-12-01T08:05:00.000Z');
  assert.deepEqual(revision.vercelCoverage.lastMonthBacktest?.forecast,usd('30'));
  assert.deepEqual(revision.vercelCoverage.lastMonthBacktest?.absoluteError,usd('4'));
  f.sql.exec("DELETE FROM cost_records WHERE reported_date='2026-11-01'");
  assert.equal((await f.read('2026-12-01T08:05:00.000Z')).vercelCoverage.lastMonthBacktest,null);
  await f.charge('2026-11-01','0');
  f.connect('peer');
  await f.charge('2026-11-03','2','team/team_fixture','2026-11-04T09:00:00.000Z','peer');
  assert.equal((await f.read('2026-12-01T08:05:00.000Z','one')).vercelCoverage.lastMonthBacktest,null);
  assert.equal((await f.read(now)).vercelCoverage.lastMonthBacktest,null);
});

test('a prior month sample cannot supply a diagnostic after the selected connection changes payer', async ()=>{
  using f = fixture();
  await f.sample('2026-11-24','1','30');
  for (let day = 1; day <= 30; day++) await f.charge('2026-11-' + String(day).padStart(2,'0'),'1');
  await f.charge('2026-12-01','1','team/team_other');
  assert.equal((await f.read('2026-12-02T08:00:00.000Z')).vercelCoverage.lastMonthBacktest,null);
  const scoped = await f.readScoped('2026-12-02T08:00:00.000Z');
  assert.equal(scoped.coverage.lastMonthBacktest,null);
  assert.deepEqual(scoped.rows[0]?.observedSubtotal,usd('1'));
  await f.charge('2026-12-02','2');
  const mixed = await f.readScoped('2026-12-03T08:00:00.000Z');
  assert.equal(mixed.coverage.state,'ambiguous_scope');
  assert.equal(mixed.coverage.lastMonthBacktest,null);
  assert.deepEqual(mixed.rows,[]);
});

test('an organization-billed marker suppresses the scoped team score until direct billing is proven again',async()=>{
  using f = fixture();
  await f.sample('2026-11-24','1','30');
  for (let day=1;day<=30;day++) await f.charge(`2026-11-${String(day).padStart(2,'0')}`,'1');
  const markerAt = '2026-12-02T08:05:00.000Z';
  await f.marker('2026-12-01',markerAt);
  assert.equal((await f.readScoped('2026-12-02T08:04:59.999Z')).coverage.lastMonthBacktest?.forecast.amount,'30');
  const changed = await f.readScoped(markerAt);
  assert.equal(changed.coverage.lastMonthBacktest,null);
  assert.deepEqual(changed.rows,[]);
  assert.equal((await f.read(markerAt,'one')).vercelCoverage.lastMonthBacktest?.forecast.amount,'30');

  f.connect('peer');
  await f.charge('2026-12-01','1','team/team_fixture','2026-12-02T08:06:00.000Z','peer');
  assert.equal((await f.readScoped('2026-12-02T08:06:00.000Z')).coverage.lastMonthBacktest,null);
  await f.charge('2026-12-01','1','team/team_fixture','2026-12-02T08:07:00.000Z');
  const restored = await f.readScoped('2026-12-02T08:07:00.000Z');
  assert.equal(restored.coverage.lastMonthBacktest?.forecast.amount,'30');
  assert.deepEqual(restored.rows[0]?.observedSubtotal,usd('1'));
});

test('the latest verified team payer change suppresses older scoped subtotals through later empty reports',async()=>{
  using f = fixture();
  await f.charge('2026-12-01','2','team/team_fixture','2026-12-03T09:00:00.000Z'); // Late backfill cannot establish today's payer.
  await f.marker('2026-12-02','2026-12-03T08:00:00.000Z',{version:'vercel/empty-report'});
  await f.marker('2026-12-02','2026-12-03T08:05:00.000Z');
  await f.marker('2026-12-02','2026-12-03T08:10:00.000Z',{version:'vercel/empty-report'});
  const changed = await f.readScoped('2026-12-03T09:00:00.000Z');
  assert.deepEqual(changed.rows,[]);
  assert.equal((await f.read('2026-12-03T09:00:00.000Z','one')).rows[0]?.observedDays,1);

  await f.charge('2026-12-03','4');
  await f.marker('2026-12-03','2026-12-04T08:05:00.000Z',{account:'team/team_unverified'});
  const restored = await f.readScoped('2026-12-04T08:05:00.000Z');
  // The unverifiable revision leaves a date gap. A separate new directly billed date can restore the scope.
  assert.deepEqual(restored.rows,[]);
  await f.charge('2026-12-04','8');
  const samePayer = await f.readScoped('2026-12-05T08:00:00.000Z');
  assert.deepEqual(samePayer.rows[0]?.observedSubtotal,usd('10'));
  assert.deepEqual(samePayer.coverage.missingDates,['2026-12-02','2026-12-03']);

  f.connect('peer');
  const peerAt = '2026-12-06T08:05:00.000Z';
  await f.marker('2026-12-05',peerAt,{connection:'peer'});
  await f.marker('2026-12-05',peerAt,{account:'team/team_unverified'});
  const unproven = await f.readScoped(peerAt);
  assert.deepEqual(unproven.rows[0]?.observedSubtotal,usd('10'));
  assert.deepEqual(unproven.coverage.missingDates,['2026-12-02','2026-12-03','2026-12-05']);
});
