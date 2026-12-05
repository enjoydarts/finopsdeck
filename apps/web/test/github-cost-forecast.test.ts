import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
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
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...args:SQLInputValue[]) => prepare(query,args),all:() => {
      reads++;
      return {results:sql.prepare(query).all(...args)};
    }};
  }
  const db = {prepare} as unknown as D1Database;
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
  const read = (at:string,options:ForecastOptions={}) => loadCurrentForecasts(db,{now:new Date(at),...options});
  return {sql,db,connect,receipt,read,get reads(){return reads;},[Symbol.dispose]:()=>sql.close()};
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
  assert.equal(f.reads-before,8);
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
  assert.equal(f.reads,11);
  assert.equal(dashboard.githubCoverage.connection?.id,app);
  assert.deepEqual(dashboard.rows[0]?.forecast,money('60'));
  assert.equal(dashboard.rows[0]?.sourceRef,githubOrganizationSummaryUrl);
  assert.equal(dashboard.rows[0]?.fixedCosts,null);
  assert.deepEqual(dashboard.fixed.totals[0]?.scheduled,money('15'));

  f.connect('personal'); f.receipt('personal','2024-04-01','100');
  assert.equal((await f.read(at)).githubCoverage.state,'ambiguous_scope');
  const before=f.reads;
  const full=await loadMonthlyForecastWithContracts(f.db,{now,connectionId:app.toUpperCase(),githubConnectionId:'personal'});
  assert.equal(f.reads-before,9);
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

test('a late retained training receipt removes the backtest even when its amount is unchanged',async () => {
  for (const scope of [personal,organization]) {
    using f=fixture();
    f.connect('selected');
    for (const day of ['01','02','03','04','05']) f.receipt('selected','2024-02-'+day,'2',scope);
    const read=() => f.read('2024-02-06T13:00:00.000Z');
    assert.deepEqual((await read()).rows[0]?.backtest,{scoredDays:2,meanAbsoluteError:money('0')});
    f.receipt('selected','2024-02-01','2',{...scope,at:'2024-02-05T00:00:00.000Z'});
    const revised=await read();
    assert.deepEqual(revised.rows[0]?.forecast,money('58'));
    assert.equal(revised.rows[0]?.backtest,null);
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
