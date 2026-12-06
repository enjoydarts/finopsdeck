import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import type { CollectionPage, CostRecord } from '../../../packages/plugin-sdk/src/index.ts';
import { loadScopedGitHubCostForecast } from '../src/lib/server/github-cost-forecast.ts';
import { captureGitHubForecast } from '../src/lib/server/github-forecast-samples.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { loadDashboardForecast, loadMonthlyForecastWithContracts } from '../src/lib/server/fixed-cost-forecast.ts';
import { loadCurrentForecasts, type ForecastOptions } from '../src/lib/server/forecasts.ts';

const metric = 'github.daily_metered_cost';
const personal = {source:githubPersonalSummaryUrl,resource:'user/123',payer:await accountKey('github','user/123')};
const organization = {source:githubOrganizationSummaryUrl,resource:'organization-id/123',payer:await accountKey('github','123')};
const money = (amount:string) => ({amount,currency:'USD'});

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.limits.exprDepth = 100;
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sql.limits.sqlLength = 100_000;
  let reads = 0;
  const hooks={beforeWrite:()=>{}};
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...args:SQLInputValue[]) => prepare(query,args),all:() => {
      reads++;
      return {results:sql.prepare(query).all(...args)};
    },first:()=>sql.prepare(query).get(...args),run:()=>sql.prepare(query).run(...args)};
  }
  const db = {prepare,batch:(statements:ReturnType<typeof prepare>[])=>{
    hooks.beforeWrite();
    return statements.map(statement=>statement.run());
  }} as unknown as D1Database;
  const connect = (id:string) => sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'github',?,'connected','2024-01-01',0)`).run(id,id);
  function receipt(id:string,date:string,amount:string|null,options:{
    source?:string;resource?:string;payer?:string|null;at?:string
  }={}) {
    const {source,resource,payer} = {...personal,...options};
    const start = date+'T00:00:00.000Z', end = new Date(Date.parse(start)+86_400_000).toISOString();
    const absence = source === githubPersonalSummaryUrl ? 'github/personal-absence' : 'github/organization-absence';
    const key = amount===null ? [absence,payer,start] : [metric,resource,'USD',start,end];
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,resource_id,
      metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,?,'daily','account',?,?)`)
      .run(id,JSON.stringify(key),amount===null ? absence : 'github/1',source,payer,start,end,amount,
        amount===null ? resource : null,metric,amount===null ? 'unknown' : 'complete',options.at ?? end);
  }
  async function capture(id:string,date:string,amount:string,scope=personal,at=date+'T12:00:00.000Z',historyDate?:string,
    clock:()=>string=()=>at) {
    const end=date+'T00:00:00.000Z',start=new Date(Date.parse(end)-86_400_000).toISOString();
    receipt(id,start.slice(0,10),amount,{...scope,at});
    const resource=scope.resource;
    const source=scope.source===githubPersonalSummaryUrl ? 'personal_usage_summary' : 'usage_summary';
    const page:CollectionPage={observations:[],sources:[{id:source,status:'available'}],
      completedDailyCostWindow:{start:start.slice(0,10),end:date,accountReceipt:{billingAccountId:resource,
        observedAt:at,completeness:'complete'}}};
    const record:CostRecord={sourceRecordKey:JSON.stringify([metric,resource,'USD',start,end]),connectionId:id,
      sourceRevision:null,mappingVersion:'github/1',focusInputVersion:null,sourceType:'provider_api',sourceRef:scope.source,
      billingAccountKey:scope.payer,billingCurrency:'USD',billingPeriodStart:null,billingPeriodEnd:null,chargePeriodStart:start,
      chargePeriodEnd:end,reportedCost:amount,estimatedCost:null,manualCost:null,serviceName:null,resourceId:null,metricId:metric,
      grain:'daily',scope:'account',completeness:'complete',observedAt:at,billedCost:null,effectiveCost:null,listCost:null,contractedCost:null};
    await captureGitHubForecast(db,{connectionId:id,generation:0,observedAt:at,historyDate},page,[record],clock);
  }
  const read = (at:string,options:ForecastOptions={}) => loadCurrentForecasts(db,{now:new Date(at),...options});
  return {sql,db,connect,receipt,capture,hooks,read,get reads(){return reads;},[Symbol.dispose]:()=>sql.close()};
}

test('GitHub uses exactly the closed UTC dates and projects signed, original USD for a leap month',async () => {
  using f=fixture();
  f.connect('personal');
  f.receipt('personal','2024-01-31','500');
  f.receipt('personal','2024-02-01','0');
  f.receipt('personal','2024-02-02','-0.00000000000000003');
  f.receipt('personal','2024-02-03','0');
  const start=await f.read('2024-02-01T00:00:00.000Z');
  assert.deepEqual(start.githubCoverage,{state:'waiting_for_period',connection:{id:'personal',label:'personal'},
    expectedThrough:null,unavailableCurrencies:[]});
  assert.deepEqual(start.rows,[]);
  const early=await f.read('2024-02-03T23:59:59.999Z');
  assert.equal(early.rows[0]?.reason,'insufficient_days');
  assert.equal(early.rows[0]?.observedDays,2);
  assert.equal(early.rows[0]?.forecast,null);
  const before=f.reads;
  const report=await f.read('2024-02-04T00:00:00.000Z');
  // The Anthropic scope lookup is part of the shared report even when the account is absent.
  assert.equal(f.reads-before,10);
  assert.deepEqual(report.githubCoverage,{state:'ready',connection:{id:'personal',label:'personal'},
    expectedThrough:'2024-02-04',unavailableCurrencies:[]});
  assert.deepEqual(report.rows,[{providerId:'github',connectionId:'personal',connectionLabel:'personal',currency:'USD',
    metricId:metric,sourceRef:githubPersonalSummaryUrl,method:'utc_daily_reported_cost_run_rate',resourceId:'account',coverage:'account',
    observedThrough:'2024-02-04',lastObservedAt:'2024-02-04T00:00:00.000Z',observedDays:3,quality:'forecast',reason:'projected',
    forecast:money('-0.00000000000000029'),
    scenarioRange:{low:money('-0.00000000000000081'),high:money('-0.00000000000000003')},backtest:null}]);
  const march=await f.read('2024-03-01T00:00:00.000Z');
  assert.equal(march.githubCoverage.state,'waiting_for_period');
  assert.deepEqual(march.rows,[]);
});

test('the selected App projects its own receipts, keeps its contract separate and rejects mixed scopes and PATs',async () => {
  using f=fixture();
  const app='aa000000-0000-4000-8000-000000000000';
  f.connect(app); f.connect('pat');
  for (const date of ['2024-04-01','2024-04-02','2024-04-03']) {
    f.receipt(app,date,'2',{...organization,resource:'organization/old-login'});
    f.receipt('pat',date,'999',{...organization,payer:null});
  }
  f.sql.prepare(`INSERT INTO fixed_contracts(id,name,billing_mode,connection_id,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
    VALUES ('plan','Plan','connection',?,'monthly','2024-04-01','2024-04-01','15','USD','exempt')`).run(app);
  const at='2024-04-04T00:00:00.000Z', now=new Date(at);
  const dashboard=await loadDashboardForecast(f.db,{now});
  assert.equal(f.reads,13);
  assert.equal(dashboard.githubCoverage.connection?.id,app);
  assert.deepEqual(dashboard.rows[0]?.forecast,money('60'));
  assert.equal(dashboard.rows[0]?.sourceRef,githubOrganizationSummaryUrl);
  assert.equal(dashboard.rows[0]?.fixedCosts,null);
  assert.deepEqual(dashboard.fixed.totals[0]?.scheduled,money('15'));

  f.connect('personal'); f.receipt('personal','2024-04-01','100');
  assert.equal((await f.read(at)).githubCoverage.state,'ambiguous_scope');
  const before=f.reads;
  const full=await loadMonthlyForecastWithContracts(f.db,{now,connectionId:app.toUpperCase(),githubConnectionId:'personal'});
  assert.equal(f.reads-before,11);
  assert.deepEqual(full.githubCoverage,dashboard.githubCoverage);
  assert.deepEqual(full.rows[0]?.forecast,money('60'));
  assert.equal(full.rows[0]?.fixedCosts,null);
  assert.equal((await f.read(at,{githubConnectionId:'personal'})).rows[0]?.observedDays,1);
  for (const githubConnectionId of ['pat','unknown',null]) {
    const refused=await f.read(at,{githubConnectionId});
    assert.equal(refused.githubCoverage.state,'no_connection');
    assert.deepEqual(refused.rows,[]);
  }
  f.receipt(app,'2024-04-02','4');
  assert.equal((await f.read(at,{githubConnectionId:app})).githubCoverage.state,'ambiguous_scope');
});

test('a peer can withdraw a selected day at the cutoff but cannot complete its history',async () => {
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected'); f.connect('peer');
    const at='2024-02-04T00:00:00.000Z', revisedAt='2024-02-04T00:01:00.000Z';
    const read=(at:string) => f.read(at,{githubConnectionId:'selected'});
    f.receipt('selected','2024-02-01','0',scope);
    f.receipt('selected','2024-02-02','0',scope);
    f.receipt('peer','2024-02-03','0',scope);
    const gap=await read(at);
    assert.equal(gap.rows[0]?.reason,'incomplete_history');
    assert.equal(gap.rows[0]?.observedThrough,'2024-02-03');
    assert.equal(gap.githubCoverage.expectedThrough,'2024-02-04');
    f.receipt('selected','2024-02-03','0',scope);
    f.receipt('peer','2024-02-02',null,{...scope,at:revisedAt});
    assert.deepEqual((await read(at)).rows[0]?.forecast,money('0'));
    const withdrawn=await read(revisedAt);
    assert.equal(withdrawn.rows[0]?.observedDays,2);
    assert.equal(withdrawn.rows[0]?.forecast,null);
    assert.equal(withdrawn.rows[0]?.scenarioRange,null);
    assert.equal(withdrawn.rows[0]?.backtest,null);
  }
});

test('confirmed GitHub scope with only absence receipts identifies unavailable USD',async () => {
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('only'); f.receipt('only','2024-02-01',null,scope);
    const report=await f.read('2024-02-04T00:00:00.000Z');
    assert.deepEqual(report.githubCoverage,{state:'unavailable',connection:{id:'only',label:'only'},
      expectedThrough:'2024-02-04',unavailableCurrencies:['USD']});
    assert.deepEqual(report.rows,[]);
  }
});

test('later training revisions preserve issued predictions while the current projection follows the revised ledger',async () => {
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected');
    for (const day of ['01','02']) f.receipt('selected','2024-02-'+day,'2',scope);
    await f.capture('selected','2024-02-04','2',scope);
    await f.capture('selected','2024-02-05','2',scope);
    f.receipt('selected','2024-02-05','2',scope);
    const read=() => f.read('2024-02-06T13:00:00.000Z');
    assert.deepEqual((await read()).rows[0]?.backtest,{scoredDays:2,meanAbsoluteError:money('0')});
    f.receipt('selected','2024-02-01','2',{...scope,at:'2024-02-05T00:00:00.000Z'});
    const revised=await read();
    assert.deepEqual(revised.rows[0]?.forecast,money('58'));
    assert.deepEqual(revised.rows[0]?.backtest,{scoredDays:2,meanAbsoluteError:money('0')});
    f.receipt('selected','2024-02-02','3',{...scope,at:'2024-02-06T12:00:00.000Z'});
    const latest=await read();
    assert.deepEqual(latest.rows[0]?.forecast,money('63.8'));
    assert.equal(latest.rows[0]?.lastObservedAt,'2024-02-06T12:00:00.000Z');
  }
});

test('a GitHub series counts toward the shared forecast limit',async () => {
  using f=fixture();
  f.connect('gh'); f.receipt('gh','2024-02-01','0');
  f.sql.exec(`
    WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<100)
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      SELECT 'a-'||n,'anthropic','Anthropic','connected','2024-01-01',0 FROM ids;
    INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
      charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    SELECT id,'day','anthropic/1','provider_api','source','USD','2024-02-01T00:00:00.000Z','2024-02-02T00:00:00.000Z',
      '1','anthropic.daily_cost','daily','account','complete','2024-02-02T00:00:00.000Z' FROM connections WHERE provider_id='anthropic'`);
  const at='2024-02-04T00:00:00.000Z';
  assert.equal((await f.read(at,{githubConnectionId:null})).rows.length,100);
  const report=await f.read(at);
  assert.equal(report.truncated,true);
  assert.deepEqual(report.rows,[]);
});

test('a corrected personal peer and a disconnected App peer cannot issue yesterday’s prediction',async () => {
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected'); f.connect('peer');
    for (const day of ['01','02','03','04']) f.receipt('selected','2024-02-'+day,'2',scope);
    f.receipt('peer','2024-02-01','9',{...scope,at:'2024-02-02T01:00:00.000Z'});
    const read=(at:string) => f.read(at,{githubConnectionId:'selected'});
    assert.equal((await read('2024-02-05T00:00:00.000Z')).rows[0]?.reason,'incomplete_history');
    if (scope===personal) f.receipt('peer','2024-02-01','2',{...scope,at:'2024-02-05T01:00:00.000Z'});
    else f.sql.prepare('DELETE FROM connections WHERE id=?').run('peer');
    const report=await read('2024-02-05T02:00:00.000Z');
    assert.deepEqual(report.rows[0]?.forecast,money('58'));
    assert.equal(report.rows[0]?.backtest,null);
  }
});

test('GitHub rechecks the entire training window, account identity and UTC day at first issue',async () => {
  const date='2024-02-04',at=date+'T12:00:00.000Z';
  for (const scope of [personal,organization]) {
    for (const race of ['revision','withdrawal','contradiction','scope','payer','generation','pause','midnight']) {
      using f=fixture();
      f.connect('selected'); f.connect('peer');
      f.receipt('selected','2024-02-01','-1.25',scope);
      f.receipt('selected','2024-02-02','0',scope);
      let attempted=false;
      f.hooks.beforeWrite=()=>{
        attempted=true;
        if (race==='revision') f.receipt('selected','2024-02-01','-1.25',{...scope,at});
        if (race==='withdrawal') f.receipt('peer','2024-02-01',null,{...scope,at});
        if (race==='contradiction') f.receipt('peer','2024-02-01','9',{...scope,at});
        if (race==='scope') f.receipt('selected','2024-01-15','7',scope===personal ? organization : personal);
        if (race==='payer') f.receipt('selected','2024-02-02','0',{...scope,resource:scope.resource+'9',payer:'a'.repeat(64),at});
        if (race==='generation') f.sql.exec('UPDATE connections SET generation=generation+1');
        if (race==='pause') f.sql.exec("UPDATE connections SET status='paused'");
      };
      const clocks=[at,race==='midnight' ? '2024-02-05T00:00:00.000Z' : at];
      await f.capture('selected',date,'-0.25',scope,at,undefined,()=>clocks.shift()!);
      assert.equal(attempted,true,race);
      assert.deepEqual(f.sql.prepare('SELECT forecast_date FROM utc_forecast_samples').all(),[],race);
    }
  }
});

test('only a regular eligible receipt issues a signed estimate, and its revised or withdrawn outcomes determine the score',async ()=>{
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected'); f.connect('peer');
    f.receipt('selected','2024-02-01','-3.000000000000000003',scope);
    f.receipt('selected','2024-02-02','0',scope);
    const at='2024-02-04T12:00:00.000Z';
    const rows=()=>f.sql.prepare('SELECT captured_at,daily_amount,month_end_amount FROM utc_forecast_samples').all().map(Object.values);
    await f.capture('selected','2024-02-04','0',scope,at,'2024-02-03');
    const read=(instant:string)=>f.read(instant,{githubConnectionId:'selected'});
    await read(at);
    assert.deepEqual(rows(),[]);
    await f.capture('selected','2024-02-04','0',scope,at);
    const issued=[[at,'-1.000000000000000001','-29.000000000000000029']];
    assert.deepEqual(rows(),issued);
    await f.capture('selected','2024-02-04','7',scope,'2024-02-04T12:01:00.000Z');
    f.receipt('selected','2024-02-04','-1.000000000000000002',scope);
    assert.deepEqual((await read('2024-02-05T00:00:00.000Z')).rows[0]?.backtest,
      {scoredDays:1,meanAbsoluteError:money('0.000000000000000001')});
    f.receipt('peer','2024-02-04',null,{...scope,at:'2024-02-05T00:01:00.000Z'});
    assert.equal((await read('2024-02-05T00:01:00.000Z')).rows[0]?.backtest,null);
    f.receipt('selected','2024-02-04','0',{...scope,at:'2024-02-05T00:02:00.000Z'});
    assert.deepEqual((await read('2024-02-05T00:02:00.000Z')).rows[0]?.backtest,
      {scoredDays:1,meanAbsoluteError:money('1.000000000000000001')});
    assert.deepEqual(rows(),issued);
  }
});

test('the seven-day checkpoint scores a complete prior UTC month on its own payer and source',async ()=>{
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected'); f.connect('peer');
    for (let i=1;i<=29;i++) f.receipt('selected','2024-02-'+String(i).padStart(2,'0'),i===29 ? '-2' : '1',scope);
    const issuedAt='2024-02-23T12:00:00.000Z';
    await f.capture('selected','2024-02-23','1',scope,issuedAt);
    const read=(at:string)=>f.read(at,{githubConnectionId:'selected'});
    const first=await read('2024-03-01T00:00:00.000Z');
    assert.equal(first.githubCoverage.state,'waiting_for_period');
    assert.deepEqual(first.githubCoverage.lastMonthBacktests,[{
      reportingPeriod:{timeZone:'UTC',periodStart:'2024-02-01',periodEnd:'2024-03-01'},
      forecastDate:'2024-02-23',issuedAt,remainingDays:7,forecast:money('29'),actual:money('26'),absoluteError:money('3')
    }]);
    const changedResource=scope.resource+'4';
    const changed={...scope,resource:changedResource,payer:await accountKey('github',scope===personal ? changedResource : '1234')};
    f.receipt('selected','2024-03-01','1',changed);
    assert.equal((await read('2024-03-02T00:00:00.000Z')).githubCoverage.lastMonthBacktests,undefined);
    f.receipt('peer','2024-02-29',null,{...scope,at:'2024-03-01T00:01:00.000Z'});
    assert.equal((await read('2024-03-01T00:01:00.000Z')).githubCoverage.lastMonthBacktests,undefined);
  }
});

const readScoped = (db:D1Database,id:string,instant:string,start='2024-02-01',end='2024-03-01') =>
  loadScopedGitHubCostForecast(db,new Date(instant),start,end,id);

test('scoped GitHub reconciles the signed net and explicit zero receipts from the same payer',async ()=>{
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected');
    f.receipt('selected','2024-02-01','-3',scope);
    f.receipt('selected','2024-02-02','0',scope);
    f.receipt('selected','2024-02-03','0',{...scope,at:'2024-02-04T05:59:00.000Z'});
    f.receipt('selected','2024-02-04','99',scope);
    const read=(at:string)=>readScoped(f.db,'selected','2024-02-04T'+at);
    const early=(await read('05:58:59.999Z')).rows[0];
    assert.equal(early?.forecast,null);
    assert.equal(early?.observedDays,2);
    assert.deepEqual(early?.observedSubtotal,money('-3'));
    for (const at of ['05:59:00.000Z','06:00:00.000Z']) {
      const row=(await read(at)).rows[0];
      assert.equal(row?.modelObservedThrough,'2024-02-04');
      assert.equal(row?.observedDays,3);
      assert.deepEqual(row?.observedSubtotal,money('-3'));
      assert.deepEqual(row?.estimatedRemainder,money('-26'));
      assert.deepEqual(row?.forecast,money('-29'));
      assert.equal(row?.sourceRef,scope.source);
    }
  }
});

test('scoped GitHub omits unconfirmed payers and removes withdrawn days from the subtotal',async ()=>{
  using f=fixture();
  for (const id of ['selected','peer','pat','forged']) f.connect(id);
  for (const [date,amount] of [['2024-02-01','2'],['2024-02-02','0'],['2024-02-03','7']] as const) {
    f.receipt('selected',date,amount,organization);
    f.receipt('pat',date,amount,{...organization,payer:null});
    f.receipt('forged',date,amount,{...organization,payer:'f'.repeat(64)});
  }
  f.receipt('peer','2024-02-03',null,{...organization,at:'2024-02-04T09:00:00.000Z'});
  const read=(id:string)=>readScoped(f.db,id,'2024-02-04T09:00:00.000Z');
  assert.equal((await read('pat')).coverage.state,'no_connection');
  assert.equal((await read('forged')).coverage.state,'ambiguous_scope');
  const row=(await read('selected')).rows[0];
  assert.equal(row?.observedDays,2);
  assert.deepEqual(row?.observedSubtotal,money('2'));
  assert.equal(row?.forecast,null);
  assert.equal(row?.estimatedRemainder,null);
  assert.equal(row?.scenarioRange,null);
});

test('scoped GitHub scores a completed prior month for its verified payer',async ()=>{
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected');
    for (let i=1;i<=29;i++) f.receipt('selected','2024-02-'+String(i).padStart(2,'0'),i===29 ? '-2' : '1',scope);
    await f.capture('selected','2024-02-23','1',scope);
    const read=(date:string)=>readScoped(f.db,'selected',date+'T01:00:00.000Z','2024-03-01','2024-04-01');
    const first=await read('2024-03-01');
    assert.equal(first.coverage.state,'waiting_for_period');
    assert.deepEqual(first.coverage.lastMonthBacktests?.[0]?.actual,money('26'));
    assert.equal((await read('2024-03-02')).coverage.lastMonthBacktests,undefined);
    f.receipt('selected','2024-03-01','1',scope);
    assert.deepEqual((await read('2024-03-02')).coverage.lastMonthBacktests?.[0]?.absoluteError,money('3'));
    f.sql.prepare("UPDATE cost_records SET source_record_key='malformed' WHERE charge_period_start=?")
      .run('2024-03-01T00:00:00.000Z');
    assert.equal((await read('2024-03-02')).coverage.lastMonthBacktests,undefined);
    const resource=scope.resource+'4';
    const payer=await accountKey('github',scope===personal ? resource : '1234');
    f.sql.exec("DELETE FROM cost_records WHERE charge_period_start='2024-03-01T00:00:00.000Z'");
    f.receipt('selected','2024-03-01','1',{...scope,resource,payer});
    assert.equal((await read('2024-03-02')).coverage.lastMonthBacktests,undefined);
  }
});
