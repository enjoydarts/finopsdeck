import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey, aimlapiWalletCharge, anthropicAnalyticsCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCostChanges, loadDashboardCostComparison, loadFocusedCostChanges } from '../src/lib/server/cost-changes.ts';
import { loadDailyCostEvidence } from '../src/lib/server/daily-cost-evidence.ts';
import { loadDashboardProjectCosts } from '../src/lib/server/dashboard-project-costs.ts';
import { loadDashboardFilterState } from '../src/lib/server/dashboard-filters.ts';
import { loadOverviewScopedSpend } from '../src/lib/server/overview-scoped-spend.ts';
import { readOverviewSpendEvidence } from '../src/lib/server/overview-spend-sources.ts';
import { uniqueAimlapiProjectCharge } from '../src/lib/server/project-history.ts';

const now = new Date('2026-12-06T15:00:00.000Z');
const ociRef = 'https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm';
const midnight = (date: string) => date + 'T00:00:00.000Z';
const tomorrow = (date: string) => new Date(Date.parse(date) + 86_400_000).toISOString();

const openaiRef = 'https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs';

function fixture(provider: 'oci'|'anthropic'|'cloudflare'|'openai'|'github'|'moonshot'|'vercel'|'aimlapi') {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const queries: string[] = [];
  const plans: string[] = [];
  const db = {prepare(query: string) {
    queries.push(query);
    return {
      all: async () => ({results:sql.prepare(query).all()}),
      bind: (...values: SQLInputValue[]) => ({
        all: () => {
          plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...values).map(({detail})=>String(detail)));
          return {results:sql.prepare(query).all(...values)};
        },
        first: () => sql.prepare(query).get(...values) ?? null
      })
    };
  }} as unknown as D1Database;
  function connect(id = 'one') {
    sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected','2026-01-01',0)")
      .run(id,provider,id);
  }
  function reading({date, amount, key = date, currency = 'USD', id = 'one', observedAt = now.toISOString(),
    account = provider === 'oci' ? 'tenancy-one' : null, source = provider === 'oci' ? ociRef : provider === 'openai' ? openaiRef : anthropicAnalyticsCostRef,
    revision = provider === 'anthropic' ? tomorrow(date) : null, completeness = 'complete'}: {
      date:string; amount:string; key?:string; currency?:string; id?:string; account?:string|null; source?:string;
      revision?:string|null; observedAt?:string; completeness?:string;
    }) {
    sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,source_type,mapping_version,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(id,key,revision,provider + '/1',source,account,currency,midnight(date),tomorrow(date),amount,provider + '.daily_cost',
        completeness,observedAt);
  }
  function detail(date: string, metric: string, resource: string, amount: string, receipt = now.toISOString(), current = false) {
    const table = current ? 'metric_current' : 'observations';
    sql.prepare(`INSERT INTO ${table} (connection_id,metric_id,resource_id,kind,unit,value,currency,source,quality,coverage,completeness,
      period_start,period_end,observed_at) VALUES ('one',?,?,'cost','money',?,'USD','api','actual','resource','complete',?,?,?)`)
      .run(metric,resource,amount,midnight(date),tomorrow(date),receipt);
  }
  function snapshot(key: string, receipt: string, details: string[][] | null) {
    sql.prepare('INSERT OR REPLACE INTO oci_cost_detail_receipts VALUES (?,?,?,?)')
      .run('one',key,receipt,details === null ? null : JSON.stringify(details));
  }
  return {db,sql,queries,plans,connect,reading,detail,snapshot,[Symbol.dispose]:() => sql.close()};
}

const aimlapiRef = 'https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions';
const aimlapiAsOf = new Date('2026-12-03T00:01:00.000Z');
const aimlapiSelection = {provider:'aimlapi',period:'monthToDate',now:aimlapiAsOf,connectionId:'one'} as const;
const aimlapiPayer = '3'.repeat(64);

function aimlapiWallet(f:ReturnType<typeof fixture>,id:string,payer=aimlapiPayer) {
  const at=aimlapiAsOf.toISOString();
  f.connect(id);
  f.sql.prepare(`UPDATE connections SET last_collected_at=?,last_attempt_at=?,collection_sources=? WHERE id=?`)
    .run(at,Date.parse(at),JSON.stringify([{id:'aimlapi-wallet',status:'available'}]),id);
  f.sql.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,
    posting_date,debit_observed_at) VALUES (?,0,?,?,?,'2026-12-02',?)`).run(id,payer,at,at,at);
  f.sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
    VALUES (?,'account','aimlapi.wallet_balance','balance','5','money','USD','api','actual','account','complete',?)`).run(id,at);
}

function aimlapiCharge(f:ReturnType<typeof fixture>,date:string,amount:string,models:readonly (readonly [string,string])[]|null,
  id='one',payer=aimlapiPayer) {
  const at=aimlapiAsOf.toISOString();
  const key=JSON.stringify([aimlapiWalletCharge,payer,date]);
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    billing_account_key,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'aimlapi/2','provider_api',?,'USD',?,?,?,?,?,?,'daily','account','complete',?)`)
    .run(id,key,aimlapiRef,payer,date,midnight(date),tomorrow(date),amount,aimlapiWalletCharge,at);
  f.sql.prepare(`INSERT INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount,model_charges)
    VALUES (?,0,?,?,?,?,?)`).run(id,payer,date,at,amount,models===null ? null : JSON.stringify(models));
}

function aimlapiWindows(f:ReturnType<typeof fixture>) {
  aimlapiWallet(f,'one');
  aimlapiCharge(f,'2026-11-01','2',[['model/vendor%2Fa','1']]);
  aimlapiCharge(f,'2026-11-02','0',[]);
  aimlapiCharge(f,'2026-12-01','7.000000000000000003',[['model/vendor%2Fa','4.000000000000000002'],['model/vendor%2Fb','2']]);
  aimlapiCharge(f,'2026-12-02','3',[['model/vendor%2Fa','1']]);
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from,effective_until) VALUES
    ('one','p','Before',5000,'2026-11-01T00:00:00.000Z','2026-12-02T00:00:00.000Z'),
    ('one','p','After',10000,'2026-12-02T00:00:00.000Z',NULL)`);
}

test('AI/ML API compares one wallet in UTC with exact named models, residual, effective projects and saved FX', async t => {
  using f=fixture('aimlapi');
  aimlapiWindows(f);
  const fetch = t.mock.method(globalThis,'fetch',()=>{throw new Error('cost comparison unexpectedly refreshed FX');});
  const report=await loadCostChanges(f.db,{...aimlapiSelection,displayCurrency:'JPY'});
  assert.equal(report.reportingTimeZone,'UTC');
  assert.equal(report.state,'ready');
  assert.deepEqual(report.windows,{current:{start:'2026-12-01',end:'2026-12-03'},previous:{start:'2026-11-01',end:'2026-11-03'}});
  const comparison=report.comparisons[0]!;
  assert.equal(comparison.currency,'USD');
  assert.equal(comparison.delta,'8.000000000000000003');
  assert.equal(comparison.aimlapiModelCoverage,'complete');
  assert.deepEqual(comparison.resources,{items:[
    {id:'model/vendor%2Fa',label:'vendor/a',current:'5.000000000000000002',previous:'1',delta:'4.000000000000000002'},
    {id:'model/vendor%2Fb',label:'vendor/b',current:'2',previous:'0',delta:'2'}
  ],residual:{current:'3.000000000000000001',previous:'1',delta:'2.000000000000000001'}});
  assert.equal(comparison.aimlapiProjectCoverage,'complete');
  assert.deepEqual(comparison.projects.items,[{id:'p',label:'After',current:'6.5000000000000000015',previous:'1',delta:'5.5000000000000000015'}]);
  assert.equal(report.fx?.comparisons[0]?.state,'missing_rate');
  assert.equal(fetch.mock.callCount(),0);
  assert.ok(f.queries.every(query=>!query.includes('fx_ecb_refresh')));

  const before=f.queries.length;
  const [summary]=await loadDashboardCostComparison(f.db,{now:aimlapiAsOf,connections:[{providerId:'aimlapi'}]});
  assert.equal(summary?.reportingTimeZone,'UTC');
  assert.equal(summary?.comparisons[0]?.delta,comparison.delta);
  assert.equal(f.queries.length,before+1);
  assert.doesNotMatch(f.queries[before]!,/model_charges|project_allocation_history/);
});

test('AI/ML API preserves verified account totals when model evidence is missing and suppresses duplicated project charges', async () => {
  using f=fixture('aimlapi');
  aimlapiWindows(f);
  f.sql.exec("UPDATE aimlapi_model_cost_days SET model_charges=NULL WHERE posting_date='2026-12-02'");
  const [ordinary]= (await loadCostChanges(f.db,aimlapiSelection)).comparisons;
  assert.equal(ordinary?.aimlapiModelCoverage,'unavailable');
  assert.deepEqual(ordinary.resources.items,[]);
  assert.equal(ordinary?.aimlapiProjectCoverage,'complete');
  aimlapiWallet(f,'peer');
  aimlapiCharge(f,'2026-12-01','7.000000000000000003',null,'peer');
  const [duplicate]=(await loadCostChanges(f.db,aimlapiSelection)).comparisons;
  assert.equal(duplicate?.delta,ordinary?.delta);
  assert.equal(duplicate?.aimlapiProjectCoverage,'unavailable');
  assert.deepEqual(duplicate.projects.items,[]);
  const focus=await loadFocusedCostChanges(f.db,{...aimlapiSelection,dimension:'projects',currency:'USD'});
  assert.equal(focus.detailState,'unavailable');
  assert.deepEqual(focus.comparisons[0]?.projects.items,[]);
  assert.equal((await loadCostChanges(f.db,{...aimlapiSelection,connectionId:undefined})).state,'ambiguous_scope');
});

test('AI/ML API duplicate project checks use a source-key index instead of scanning unrelated ledger rows', () => {
  using f=fixture('aimlapi');
  const unique=uniqueAimlapiProjectCharge("'one'","'2026-12-01T00:00:00.000Z'","'2026-12-02T00:00:00.000Z'","'receipt'");
  const plan=f.sql.prepare('EXPLAIN QUERY PLAN SELECT '+unique).all().map(row=>String(row.detail));
  assert.ok(plan.some(row=>/SEARCH duplicate USING (?:COVERING )?INDEX aimlapi_project_duplicate_source .*source_record_key=/.test(row)),plan.join('\n'));
});

test('AI/ML API keeps totals and project rules when model details exceed the final response budget', async () => {
  using f=fixture('aimlapi');
  aimlapiWallet(f,'one');
  for (let i=0;i<14;i++) {
    const date=new Date(aimlapiAsOf.getTime()-(i+1)*86_400_000).toISOString().slice(0,10);
    const models=Array.from({length:64},(_,n)=>[
      'model/'+date+'-'+String(n).padStart(2,'0')+'-model-variant-synthetic','0'
    ] as const);
    aimlapiCharge(f,date,'1',models);
  }
  const report=await loadCostChanges(f.db,{...aimlapiSelection,period:'week'});
  const [comparison]=report.comparisons;
  assert.equal(report.state,'ready');
  assert.equal(comparison?.delta,'0');
  assert.equal(comparison.aimlapiModelCoverage,'too_many');
  assert.deepEqual(comparison.resources,{items:[],residual:{current:'7',previous:'7',delta:'0'}});
  assert.equal(comparison.aimlapiProjectCoverage,'complete');
});

const vercelMetric = 'vercel.daily_billed_cost';
const vercelRef = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';
const fall = {start:'2026-11-01T07:00:00.000Z',end:'2026-11-02T08:00:00.000Z'};
const october = {start:'2026-10-01T07:00:00.000Z',end:'2026-10-02T07:00:00.000Z'};
const fallAsOf = new Date('2026-11-02T08:30:00.000Z');
const fallComparison = {provider:'vercel',period:'monthToDate',now:fallAsOf} as const;

async function vercelCost(f:ReturnType<typeof fixture>,day:typeof fall,amount:string,options:{
  connection?:string;resource?:string;observed?:string;sourceKey?:string;version?:string;
}={}) {
  const {connection='one',resource='organization/org_fixture',observed=fallAsOf.toISOString(),version='vercel/2'}=options;
  const payer=await accountKey('vercel',resource.startsWith('team/') ? resource : resource.slice('organization/'.length));
  const key=options.sourceKey ?? JSON.stringify([vercelMetric,resource,'USD',day.start,day.end]);
  f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,focus_input_version,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,?,'native_focus','1.3',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
    .run(connection,key,version,vercelRef,payer,day.start,day.end,day.start.slice(0,10),amount,vercelMetric,observed);
  return key;
}

test('Vercel compares the 25-hour Pacific fall-back date, exact signed USD and historical project remainder', async () => {
  using f=fixture('vercel');
  f.connect();
  await vercelCost(f,october,'0');
  await vercelCost(f,fall,'-8.000000000000000002');
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Before Pacific close',2500,'2026-11-02T04:00:00.000Z')`);
  const [overview]=await loadDashboardCostComparison(f.db,{now:fallAsOf,connections:[{providerId:'vercel'}]});
  assert.equal(overview?.state,'ready');
  assert.equal(f.queries.length,1);
  assert.equal(overview.reportingTimeZone,'America/Los_Angeles');
  assert.equal(overview.comparisons[0]?.delta,'-8.000000000000000002');
  const report=await loadCostChanges(f.db,fallComparison);
  assert.deepEqual(report.windows,{previous:{start:'2026-10-01',end:'2026-10-02'},current:{start:'2026-11-01',end:'2026-11-02'}});
  const comparison=report.comparisons[0]!;
  assert.equal(comparison.currency,'USD');
  assert.deepEqual(comparison.projects.items,[{id:'p',label:'Before Pacific close',current:'-2.0000000000000000005',previous:'0',delta:'-2.0000000000000000005'}]);
  assert.equal(comparison.projects.residual.delta,'-6.0000000000000000015');
  for (const dimension of [comparison.services,comparison.resources]) {
    assert.deepEqual(dimension,{items:[],residual:{current:'-8.000000000000000002',previous:'0',delta:'-8.000000000000000002'}});
  }
});

test('Vercel Overview and its focused detail reuse the same matched product evidence', async () => {
  using f=fixture('vercel');
  f.connect();
  const earlier=await vercelCost(f,october,'2');
  const newer=await vercelCost(f,fall,'4.000000000000000001');
  const insert=f.sql.prepare(`INSERT INTO vercel_daily_cost_breakdowns
    (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products)
    SELECT connection_id,source_record_key,observed_at,billing_account_key,billed_cost,?
    FROM cost_records WHERE connection_id='one' AND source_record_key=?`);
  for (const [key,label,amount] of [[earlier,'Old SKU','2'],[newer,'New SKU','4.000000000000000001']]) {
    insert.run(JSON.stringify([{id:'SKU 1',label,amount}]),key);
  }
  const [overview]=await loadDashboardCostComparison(f.db,{now:fallAsOf,connections:[{providerId:'vercel'}],includeBreakdown:true});
  const products=overview!.breakdowns!.USD!.services;
  assert.equal(products.state,'ready');
  assert.ok('items' in products);
  assert.deepEqual(products.items,[{id:'sku/SKU%201',label:'New SKU',current:'4.000000000000000001',previous:'2',delta:'2.000000000000000001'}]);
  const focused=await loadFocusedCostChanges(f.db,{...fallComparison,currency:'USD',dimension:'services'});
  assert.equal(focused.detailState,'ready');
  assert.equal(focused.comparisons[0]?.vercelProductCoverage,'complete');
  assert.deepEqual(focused.comparisons[0]?.services.items,products.items);
  const [manual]=(await loadCostChanges(f.db,fallComparison)).comparisons;
  assert.equal(manual?.vercelTeamCoverage,'unavailable');
  assert.deepEqual(manual?.services.items,products.items);
});

test('Vercel waits for Pacific midnight across spring-forward and rejects a synthetic 24-hour interval', async () => {
  using f=fixture('vercel');
  f.connect();
  const first={start:'2026-03-07T08:00:00.000Z',end:'2026-03-08T08:00:00.000Z'};
  const spring={start:first.end,end:'2026-03-09T07:00:00.000Z'};
  const observed='2026-03-09T07:00:00.000Z';
  const day=(asOf:string)=>loadCostChanges(f.db,{provider:'vercel',period:'day',now:new Date(asOf)});
  await vercelCost(f,first,'3',{observed});
  assert.equal((await day('2026-03-09T06:59:59.999Z')).windows?.current.end,'2026-03-08');
  await vercelCost(f,{...spring,end:'2026-03-09T08:00:00.000Z'},'50',{observed});
  assert.deepEqual((await day(observed)).gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
  await vercelCost(f,spring,'0',{observed});
  assert.equal((await day(observed)).comparisons[0]?.delta,'-3');
});

test('Vercel requires an explicit connection and withholds contrary same-payer receipts without borrowing a missing day', async () => {
  using f=fixture('vercel');
  f.connect(); f.connect('two');
  const team={resource:'team/team_fixture'};
  await vercelCost(f,october,'4',team);
  const second=await vercelCost(f,fall,'12',{...team,connection:'two'});
  const select=(connectionId?:string)=>loadCostChanges(f.db,{...fallComparison,connectionId});
  assert.equal((await select()).state,'ambiguous_scope');
  assert.equal((await select('missing')).state,'no_connection');
  assert.deepEqual((await select('one')).gaps,[{currency:'USD',previousObservedDays:1,currentObservedDays:0}]);
  await vercelCost(f,fall,'11',team);
  assert.equal((await select('one')).state,'unavailable');
  f.sql.prepare("UPDATE cost_records SET billed_cost='11' WHERE connection_id='two' AND source_record_key=?").run(second);
  assert.equal((await select('one')).comparisons[0]?.delta,'7');
  await vercelCost(f,fall,'11',{resource:'organization/org_new'});
  assert.equal((await select('one')).state,'ambiguous_scope');
});

test('Vercel uses the newest peer evidence as of the request and ignores unrelated payers', async () => {
  using f=fixture('vercel');
  for (const id of ['one','two','three','other']) f.connect(id);
  const ownAt='2026-11-02T08:01:00.000Z';
  const revised='2026-11-02T08:02:00.000Z';
  const confirmed='2026-11-02T08:03:00.000Z';
  await vercelCost(f,october,'2',{observed:ownAt});
  await vercelCost(f,fall,'5',{observed:ownAt});
  await vercelCost(f,fall,'6',{connection:'two',observed:revised});
  await vercelCost(f,fall,'5',{connection:'three',observed:confirmed});
  await vercelCost(f,fall,'40',{connection:'other',resource:'organization/org_unrelated',observed:confirmed});
  const asOf=(instant:string)=>loadCostChanges(f.db,{...fallComparison,connectionId:'one',now:new Date(instant)});
  assert.equal((await asOf(ownAt)).comparisons[0]?.delta,'3');
  assert.equal((await asOf(revised)).state,'unavailable');
  assert.equal((await asOf(confirmed)).comparisons[0]?.delta,'3');
});

test('Vercel withholds withdrawals at the as-of boundary, recovers on a later charge, and detects a changed payer in an empty report', async () => {
  using f=fixture('vercel');
  f.connect();
  const observed='2026-11-02T08:05:00.000Z';
  const recovered='2026-11-02T08:20:00.000Z';
  await vercelCost(f,october,'0',{observed});
  const key=await vercelCost(f,fall,'2',{observed});
  async function marker(resource:string,at:string) {
    const payer=await accountKey('vercel',resource.slice('organization/'.length));
    const version='vercel/empty-report';
    f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES ('one',?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
      .run(JSON.stringify([version,payer,fall.start,at]),version,vercelRef,payer,fall.start,fall.end,resource,vercelMetric,at);
  }
  const withdrawn='2026-11-02T08:10:00.000Z';
  await marker('organization/org_fixture',withdrawn);
  const asOf=(instant:string)=>loadCostChanges(f.db,{...fallComparison,now:new Date(instant)});
  assert.equal((await asOf(observed)).comparisons[0]?.delta,'2');
  assert.deepEqual((await asOf(withdrawn)).gaps,[{currency:'USD',previousObservedDays:1,currentObservedDays:0}]);
  f.sql.prepare("UPDATE cost_records SET billed_cost='1.5',observed_at=? WHERE source_record_key=?").run(recovered,key);
  assert.equal((await asOf(recovered)).comparisons[0]?.delta,'1.5');
  await marker('organization/org_new',recovered);
  assert.equal((await asOf(recovered)).state,'ambiguous_scope');
});

test('Vercel recognizes both historical and timestamped team-to-parent receipts when the saved payer has changed', async () => {
  using f=fixture('vercel');
  f.connect();
  await vercelCost(f,october,'1');
  await vercelCost(f,fall,'2');
  const resource='team/team_former';
  const payer=await accountKey('vercel',resource);
  const version='vercel/team-payer-change';
  const at=fallAsOf.toISOString();
  for (const key of [[version,payer,fall.start],[version,payer,fall.start,at]]) {
    f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES ('one',?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
      .run(JSON.stringify(key),version,vercelRef,payer,fall.start,fall.end,resource,vercelMetric,at);
    assert.equal((await loadCostChanges(f.db,fallComparison)).state,'ambiguous_scope');
    f.sql.prepare('DELETE FROM cost_records WHERE source_record_key=?').run(JSON.stringify(key));
  }
});

test('Vercel compares only complete native BilledCost with verified day, stable source identity and payer hash', async () => {
  using f=fixture('vercel');
  f.connect();
  await vercelCost(f,october,'2.5');
  const key=await vercelCost(f,fall,'3.5');
  const changes=[
    ["source_type='provider_api'","source_type='native_focus'"],
    ["mapping_version='vercel/legacy_utc_day'","mapping_version='vercel/2'"],
    ["metric_id='vercel.cli_total_cost'","metric_id='vercel.daily_billed_cost'"],
    ["focus_input_version='1.2'","focus_input_version='1.3'"],
    ["billing_currency='EUR'","billing_currency='USD'"],
    ["source_ref='https://example.test/other'","source_ref='"+vercelRef+"'"],
    ["completeness='partial'","completeness='complete'"],
    ["reported_date='2026-10-31'","reported_date='2026-11-01'"],
    ["billed_cost='-0'","billed_cost='3.5'"],
    ["billed_cost=x'31'","billed_cost='3.5'"],
    ["billed_cost=NULL,effective_cost='3.5'","billed_cost='3.5',effective_cost=NULL"],
    ["observed_at='2026-11-01T12:00:00.000Z'","observed_at='"+fallAsOf.toISOString()+"'"],
    ["billing_account_key='"+'b'.repeat(64)+"'","billing_account_key='"+await accountKey('vercel','org_fixture')+"'"]
  ];
  for (const [invalid,restore] of changes) {
    f.sql.prepare('UPDATE cost_records SET '+invalid+' WHERE source_record_key=?').run(key);
    assert.equal((await loadCostChanges(f.db,fallComparison)).state,'unavailable',invalid);
    f.sql.prepare('UPDATE cost_records SET '+restore+' WHERE source_record_key=?').run(key);
  }
  await vercelCost(f,fall,'30',{sourceKey:'broken at same receipt'});
  assert.equal((await loadCostChanges(f.db,fallComparison)).state,'unavailable');
});

test('Vercel weekly and calendar-month windows follow the Pacific month boundary and cached FX uses the UTC closing date', async () => {
  using f=fixture('vercel');
  const month=(now:string)=>loadCostChanges(f.db,{provider:'vercel',period:'month',now:new Date(now)});
  assert.deepEqual((await month('2026-12-01T07:59:59.999Z')).windows,{
    previous:{start:'2026-09-01',end:'2026-10-01'},current:{start:'2026-10-01',end:'2026-11-01'}});
  assert.deepEqual((await month('2026-12-01T08:00:00.000Z')).windows,{
    previous:{start:'2026-10-01',end:'2026-11-01'},current:{start:'2026-11-01',end:'2026-12-01'}});
  assert.deepEqual((await loadCostChanges(f.db,{...fallComparison,period:'week'})).windows,{
    previous:{start:'2026-10-19',end:'2026-10-26'},current:{start:'2026-10-26',end:'2026-11-02'}});
  f.connect();
  await vercelCost(f,october,'2');
  await vercelCost(f,fall,'3');
  f.sql.exec(`INSERT INTO fx_rates(base_currency,quote_currency,rate_date,rate,source) VALUES
    ('USD','JPY','2026-10-02','100','saved'),('USD','JPY','2026-11-01','120','saved'),('USD','JPY','2026-11-02','150','saved')`);
  const result=await loadCostChanges(f.db,{...fallComparison,displayCurrency:'JPY'});
  assert.deepEqual(result.fx?.comparisons,[{currency:'USD',state:'ready',previous:'200',current:'450',delta:'250',constantRateDelta:'100',
    fxEffect:'150',referenceDate:'2026-10-01',rates:[
      {date:'2026-10-01',rateDate:'2026-10-02',rate:'100',source:'saved'},
      {date:'2026-11-01',rateDate:'2026-11-02',rate:'150',source:'saved'}
    ]}]);
});

test('Vercel retains a corrected month after repeated empty backfills for the same payer and charge day', async () => {
  using f=fixture('vercel');
  f.connect();
  await vercelCost(f,october,'2');
  await vercelCost(f,fall,'5');
  const payer=await accountKey('vercel','org_fixture');
  f.sql.prepare(`WITH RECURSIVE times(t) AS (VALUES(0) UNION ALL SELECT t+1 FROM times WHERE t<512),
    receipts(at) AS (SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?, '+'||t||' hours') FROM times)
    INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
      charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT 'one',json_array('vercel/empty-report',?2,?3,at),'vercel/empty-report','provider_api',?4,?2,'USD',?3,?1,
      'organization/org_fixture',?5,'daily','account','unknown',at FROM receipts`).run(october.end,payer,october.start,vercelRef,vercelMetric);
  const [report]=await loadDashboardCostComparison(f.db,{now:fallAsOf,connections:[{providerId:'vercel'}]});
  assert.equal(report?.state,'ready');
  assert.equal(report.comparisons[0]?.delta,'3');
  assert.equal(f.queries.length,1);
});

test('Moonshot calendar compares ready Shanghai dates across leap month and year boundaries', async () => {
  using f = fixture('moonshot');
  const report = (period: 'day'|'week'|'monthToDate'|'month', instant: string) =>
    loadCostChanges(f.db,{provider:'moonshot',period,now:new Date(instant)});

  const beforeLeapBill = '2028-02-29T22:59:59.999Z';
  const leapBillReady = '2028-02-29T23:00:00.000Z';
  assert.deepEqual((await report('day',beforeLeapBill)).windows,{
    current:{start:'2028-02-28',end:'2028-02-29'}, previous:{start:'2028-02-27',end:'2028-02-28'}
  });
  assert.deepEqual((await report('day',leapBillReady)).windows,{
    current:{start:'2028-02-29',end:'2028-03-01'}, previous:{start:'2028-02-28',end:'2028-02-29'}
  });
  assert.equal((await report('monthToDate',beforeLeapBill)).windows,null);
  assert.deepEqual((await report('month',beforeLeapBill)).windows,{
    current:{start:'2028-01-01',end:'2028-02-01'}, previous:{start:'2027-12-01',end:'2028-01-01'}
  });
  assert.deepEqual((await report('month',leapBillReady)).windows,{
    current:{start:'2028-02-01',end:'2028-03-01'}, previous:{start:'2028-01-01',end:'2028-02-01'}
  });

  const firstNewYearBill = await report('monthToDate','2027-01-01T23:00:00.000Z');
  assert.equal(firstNewYearBill.reportingTimeZone,'Asia/Shanghai');
  assert.deepEqual(firstNewYearBill.windows,{
    current:{start:'2027-01-01',end:'2027-01-02'}, previous:{start:'2026-12-01',end:'2026-12-02'}
  });
  assert.deepEqual((await report('week','2026-12-31T23:00:00.000Z')).windows,{
    current:{start:'2026-12-25',end:'2027-01-01'}, previous:{start:'2026-12-18',end:'2026-12-25'}
  });
});

test('GitHub personal overview, full and focused comparisons agree without borrowing older product evidence', async () => {
  using f = fixture('github');
  f.connect();
  const payer = await accountKey('github','user/567');
  const asOf = new Date('2026-12-02T15:00:00.000Z');
  const observed = asOf.toISOString();
  const total = f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_type,mapping_version,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('one',?,'provider_api','github/1',?,?,'USD',?,?,?,'github.daily_metered_cost','daily','account','complete',?)`);
  const details = f.sql.prepare(`INSERT INTO github_cost_product_receipts
    (connection_id,source_record_key,observed_at,details) VALUES ('one',?,?,?)`);
  for (const [date,amount,products] of [
    ['2026-11-01','1',[['product/actions','Actions','1']]],
    ['2026-12-01','2.000000000000000002',[
      ['product/actions','Actions','3.000000000000000002'],['product/packages','Packages','-1']]]
  ] as const) {
    const key = JSON.stringify(['github.daily_metered_cost','user/567','USD',midnight(date),tomorrow(date)]);
    total.run(key,githubPersonalSummaryUrl,payer,midnight(date),tomorrow(date),amount,observed);
    details.run(key,observed,JSON.stringify(products));
  }
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Project',5000,'2026-11-01')`);
  const options = {provider:'github',period:'monthToDate',now:asOf} as const;
  const [overview] = await loadDashboardCostComparison(f.db,{now:asOf,connections:[{providerId:'github'}]});
  assert.equal(overview?.state,'ready');
  assert.equal(overview.comparisons[0]?.delta,'1.000000000000000002');
  assert.equal(f.queries.length,1);
  assert.ok(f.queries.every(query=>!query.includes('github_cost_product_receipts')));

  const report = await loadCostChanges(f.db,options);
  assert.deepEqual(report.comparisons[0]?.services.items.map(({label,delta})=>[label,delta]),
    [['Actions','2.000000000000000002'],['Packages','-1']]);
  assert.equal(report.comparisons[0]?.services.residual.delta,'0');
  assert.equal(report.comparisons[0]?.projects.items[0]?.delta,'0.500000000000000001');
  const [expanded] = await loadDashboardCostComparison(f.db,{now:asOf,connections:[{providerId:'github'}],includeBreakdown:true});
  assert.equal(expanded?.breakdowns?.USD?.services.state,'ready');
  const focus = await loadFocusedCostChanges(f.db,{...options,connectionId:'one',currency:'USD',dimension:'services'});
  assert.equal(focus.detailState,'ready');
  assert.deepEqual(focus.comparisons[0]?.services,report.comparisons[0]?.services);

  f.sql.exec("UPDATE github_cost_product_receipts SET observed_at='2026-12-02T14:55:00.000Z'");
  const gap = await loadCostChanges(f.db,options);
  assert.equal(gap.comparisons[0]?.delta,overview.comparisons[0]?.delta);
  assert.deepEqual(gap.comparisons[0]?.services.items,[]);
  assert.equal(gap.comparisons[0]?.projects.items[0]?.delta,'0.500000000000000001');
  assert.equal((await loadFocusedCostChanges(f.db,{...options,connectionId:'one',currency:'USD',dimension:'services'})).detailState,
    'unavailable');
});

test('GitHub organization Overview uses the same bounded totals and breakdowns as manual Costs', async () => {
  using f = fixture('github');
  f.sql.limits.exprDepth = 100;
  f.connect(); f.connect('peer'); f.connect('pat');
  const payer = await accountKey('github','567');
  const resource = 'organization-id/567';
  const metered = 'github.daily_metered_cost';
  const cutoff = '2026-12-02T15:00:00.000Z';
  const amountAt = '2026-12-02T14:00:00.000Z';
  const latest = '2026-12-02T16:00:00.000Z';
  const total = f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_type,mapping_version,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'provider_api','github/1',?,?,'USD',?,?,?,?,'daily','account','complete',?)`);
  const details = f.sql.prepare(`INSERT INTO github_cost_product_receipts
    (connection_id,source_record_key,observed_at,details) VALUES ('one',?,?,?)`);
  for (const [date,amount] of [['2026-11-01','2'],['2026-12-01','4.000000000000000002']] as const) {
    const key = JSON.stringify([metered,resource,'USD',midnight(date),tomorrow(date)]);
    total.run('one',key,githubOrganizationSummaryUrl,payer,midnight(date),tomorrow(date),amount,metered,amountAt);
    const patKey = JSON.stringify([metered,'organization/pat','USD',midnight(date),tomorrow(date)]);
    total.run('pat',patKey,githubOrganizationSummaryUrl,null,midnight(date),tomorrow(date),'100',metered,amountAt);
    details.run(key,amountAt,JSON.stringify([['product/actions','Actions',amount]]));
  }
  f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_type,mapping_version,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('peer',?,'provider_api','github/organization-absence',?,?,'USD',?,?,?,?,'daily','account','partial',?)`)
    .run(JSON.stringify(['github/organization-absence',payer,midnight('2026-12-01')]),githubOrganizationSummaryUrl,payer,
      midnight('2026-12-01'),tomorrow('2026-12-01'),resource,metered,latest);
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Project',5000,'2026-12-01T00:00:00.000Z')`);
  const options = {now:new Date(cutoff),connections:[{providerId:'github'}]};
  const [overview] = await loadDashboardCostComparison(f.db,options);
  assert.equal(overview?.state,'ready');
  assert.deepEqual(overview.connection,{id:'one',label:'one'});
  assert.equal(overview.comparisons[0]?.delta,'2.000000000000000002');
  assert.equal(f.queries.length,2);
  assert.ok(f.queries.every(query=>!(/github_cost_product_receipts|project_allocation_history|fx_ecb/.test(query))));
  const [expanded] = await loadDashboardCostComparison(f.db,{...options,includeBreakdown:true});
  const manual = await loadCostChanges(f.db,{now:options.now,provider:'github',period:'monthToDate',connectionId:'one'});
  assert.equal(expanded?.comparisons[0]?.delta,manual.comparisons[0]?.delta);
  const {services,projects} = expanded?.breakdowns?.USD ?? {};
  assert.ok(services?.state === 'ready' && projects?.state === 'ready');
  assert.deepEqual(services.items,manual.comparisons[0]?.services.items);
  assert.deepEqual(projects.items,manual.comparisons[0]?.projects.items);

  const before = f.queries.length;
  const [ambiguous] = await loadDashboardCostComparison(f.db,{...options,now:new Date(latest)});
  assert.equal(ambiguous?.state,'ambiguous_scope');
  assert.deepEqual(ambiguous.comparisons,[]);
  assert.equal(f.queries.length,before+1);
  const [beforeClosedDay] = await loadDashboardCostComparison(f.db,{...options,now:new Date('2026-12-01T23:59:59.999Z')});
  assert.equal(beforeClosedDay?.state,'waiting_for_period');
  assert.equal(f.queries.length,before+1);
});

test('OpenAI daily comparison uses closure, original signed amounts and saved local allocation', async () => {
  using f = fixture('openai');
  f.connect();
  f.reading({date:'2026-12-04',amount:'0',currency:'EUR'});
  f.reading({date:'2026-12-05',amount:'-1.000000000000000005',currency:'EUR',observedAt:'2026-12-07T00:00:00.000Z'});
  f.reading({date:'2026-12-06',amount:'900',currency:'EUR'});
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Project',5000,'2026-12-05')`);

  const asOf = new Date('2026-12-07T15:00:00.000Z');
  const report = await loadCostChanges(f.db,{provider:'openai',period:'day',now:asOf});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.connection,{id:'one',label:'one'});
  assert.deepEqual(report.comparisons.map(row=>[row.currency,row.previous,row.current,row.delta]),
    [['EUR','0','-1.000000000000000005','-1.000000000000000005']]);
  assert.equal(report.comparisons[0]!.projects.items[0]?.current,'-0.5000000000000000025');
  assert.deepEqual(report.comparisons[0]!.services.items,[]);
  assert.equal(f.queries.length,1);
  assert.match(f.queries[0]!,/INDEXED BY cost_records_openai_charge_days/);

  f.connect('another');
  f.reading({id:'another',date:'2026-12-05',amount:'110',currency:'EUR'});
  assert.equal((await loadCostChanges(f.db,{provider:'openai',period:'day',now:asOf})).state,'ambiguous_scope');
  assert.deepEqual(await loadCostChanges(f.db,{provider:'openai',period:'day',now:asOf,connectionId:'one'}),report);
  const missing = await loadCostChanges(f.db,{provider:'openai',period:'day',now:asOf,connectionId:'no-such-scope'});
  assert.equal(missing.state,'no_connection');
});

test('OpenAI waits for the exact UTC receipt maturity boundary without hiding early raw evidence',async()=>{
  using f=fixture('openai');
  f.connect();
  const currency='EUR';
  f.reading({date:'2026-12-03',amount:'5',currency,observedAt:'2026-12-05T00:00:00.000Z'});
  f.reading({date:'2026-12-04',amount:'0',currency,observedAt:'2026-12-06T00:00:00.000Z'});
  f.reading({date:'2026-12-05',amount:'99',currency,observedAt:'2026-12-06T00:00:00.001Z'});
  const early='2026-12-06T00:00:00.001Z';
  const read=(at:string,period:'day'|'week'|'monthToDate'='day')=>
    loadCostChanges(f.db,{provider:'openai',period,now:new Date(at),connectionId:'one'});
  const before=await read(early);
  assert.deepEqual(before.windows,{current:{start:'2026-12-04',end:'2026-12-05'},previous:{start:'2026-12-03',end:'2026-12-04'}});
  assert.deepEqual(before.comparisons.map(({previous,current,delta})=>[previous,current,delta]),[['5','0','-5']]);
  assert.deepEqual((await read(early,'week')).windows,{current:{start:'2026-11-28',end:'2026-12-05'},
    previous:{start:'2026-11-21',end:'2026-11-28'}});
  const raw=await loadDailyCostEvidence(f.db,{provider:'openai',connectionId:'one',start:'2026-12-05',end:'2026-12-06',observedThrough:early});
  assert.deepEqual(raw.rows.map(({amount})=>amount),['99']);
  const cutoff='2026-12-07T00:00:00.000Z';
  const awaiting=await read(cutoff);
  assert.equal(awaiting.windows?.current.start,'2026-12-05');
  assert.deepEqual(awaiting.gaps,[{currency,currentObservedDays:0,previousObservedDays:1}]);
  f.reading({date:'2026-12-05',key:'one-ms-early',amount:'88',currency,observedAt:'2026-12-06T23:59:59.999Z'});
  f.reading({date:'2026-12-05',key:'future',amount:'77',currency,observedAt:'2026-12-07T00:00:00.001Z'});
  assert.equal((await read(cutoff)).state,'unavailable');
  f.reading({date:'2026-12-05',key:'boundary',amount:'-1.000000000000000005',currency,observedAt:cutoff});
  const mature=await read(cutoff);
  assert.deepEqual(mature.comparisons.map(({previous,current,delta})=>[previous,current,delta]),
    [['0','-1.000000000000000005','-1.000000000000000005']]);
  assert.equal((await read('2026-12-07T00:00:00.001Z')).comparisons[0]?.current,'77');
});

test('OpenAI keeps the recently completed UTC month and withholds its comparison until the last day matures',async()=>{
  using f=fixture('openai');
  f.connect();
  const from=Date.parse('2026-10-01');
  const end=Date.parse('2026-12-01');
  for (let at=from;at<end;at+=86_400_000) {
    const date=new Date(at).toISOString().slice(0,10);
    const observedAt=date==='2026-11-30'?'2026-12-01T00:00:00.001Z':new Date(at+2*86_400_000).toISOString();
    f.reading({date,amount:'1',observedAt});
  }
  const compare=(period:'month'|'monthToDate',at:string)=>loadCostChanges(f.db,{provider:'openai',period,now:new Date(at)});
  const waiting=await compare('month','2026-12-01T03:00:00.000Z');
  assert.deepEqual(waiting.windows,{current:{start:'2026-11-01',end:'2026-12-01'},previous:{start:'2026-10-01',end:'2026-11-01'}});
  assert.deepEqual(waiting.gaps,[{currency:'USD',currentObservedDays:29,previousObservedDays:31}]);
  assert.equal((await compare('monthToDate','2026-12-02T00:00:00.000Z')).windows,null);
  assert.equal((await loadDashboardCostComparison(f.db,{connections:[{providerId:'openai'}],
    now:new Date('2026-12-02T00:00:00.000Z')}))[0]?.state,'waiting_for_period');
  assert.equal((await compare('month','2026-12-02T00:00:00.000Z')).state,'unavailable');

  f.reading({date:'2026-11-30',key:'mature',amount:'0',observedAt:'2026-12-02T00:00:00.000Z'});
  const ready=await compare('month','2026-12-02T00:00:00.000Z');
  assert.deepEqual(ready.windows,waiting.windows);
  assert.deepEqual(ready.comparisons.map(({current,previous})=>[current,previous]),[['29','31']]);
});

test('OpenAI omits superseded currencies and withholds tied, incomplete or absent latest evidence', async () => {
  using f = fixture('openai');
  f.connect();
  const options = {provider:'openai',period:'day',now:new Date('2026-12-07T15:00:00.000Z')} as const;
  f.reading({date:'2026-12-04',amount:'0',currency:'EUR'});
  f.reading({date:'2026-12-05',key:'early',amount:'500',currency:'USD',observedAt:'2026-12-07T02:00:00.000Z'});
  f.reading({date:'2026-12-05',key:'latest',amount:'2.01',currency:'EUR',observedAt:'2026-12-07T03:00:00.000Z'});
  f.reading({date:'2026-12-05',key:'future',amount:'600',currency:'EUR',observedAt:'2026-12-07T16:00:00.000Z'});
  let report = await loadCostChanges(f.db,options);
  assert.deepEqual(report.comparisons.map(row=>[row.currency,row.current]),[['EUR','2.01']]);
  assert.deepEqual(report.gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:0}]);

  f.reading({date:'2026-12-05',key:'tie',amount:'2.01',currency:'USD',observedAt:'2026-12-07T03:00:00.000Z'});
  assert.equal((await loadCostChanges(f.db,options)).state,'unavailable');
  f.reading({date:'2026-12-05',key:'incomplete',amount:'4',currency:'EUR',completeness:'partial',observedAt:'2026-12-07T05:00:00.000Z'});
  assert.equal((await loadCostChanges(f.db,options)).state,'unavailable');

  const receipt = f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)');
  receipt.run('one','2026-12-05','2026-12-07T06:00:00.000Z');
  f.reading({date:'2026-12-05',key:'same-time',amount:'0',currency:'EUR',observedAt:'2026-12-07T06:00:00.000Z'});
  assert.equal((await loadCostChanges(f.db,options)).state,'unavailable');
  f.reading({date:'2026-12-05',key:'recovered',amount:'0',currency:'EUR',observedAt:'2026-12-07T07:00:00.000Z'});
  report = await loadCostChanges(f.db,options);
  assert.deepEqual(report.comparisons.map(row=>[row.currency,row.current]),[['EUR','0']]);
});

test('OpenAI previous-month comparisons use matching UTC dates and a single indexed overview read', async () => {
  using f = fixture('openai');
  f.connect();
  const monthNow = new Date('2026-12-05T13:00:00.000Z');
  const observedAt = monthNow.toISOString();
  for (const day of ['01','02','03']) {
    f.reading({date:'2026-11-'+day,amount:'0.1',observedAt});
    f.reading({date:'2026-12-'+day,amount:'0.2',observedAt});
  }
  f.reading({date:'2026-11-04',amount:'100',observedAt});
  f.reading({date:'2026-12-04',amount:'900',observedAt});

  const options = {provider:'openai',period:'monthToDate',now:monthNow} as const;
  const [overview] = await loadDashboardCostComparison(f.db,{now:monthNow,connections:[{providerId:'openai'}]});
  assert.equal(f.queries.length,1);
  const direct = await loadCostChanges(f.db,options);
  assert.equal(overview?.state,'ready');
  assert.equal(direct.windows?.current.end,'2026-12-04');
  assert.equal(direct.windows?.previous.end,'2026-11-04');
  assert.equal(direct.comparisons[0]?.previous,'0.3');
  assert.equal(direct.comparisons[0]?.current,'0.6');
  assert.equal(overview.comparisons[0]?.delta,direct.comparisons[0]?.delta);
  const scoped = await loadOverviewScopedSpend(f.db,{active:true,invalid:false,sections:[],projects:[],
    accounts:[{id:'one',label:'one',providerId:'openai'}],filters:{connection:'one',currency:'USD'}},monthNow);
  assert.equal(scoped?.series[0]?.total,direct.comparisons[0]?.current);
  assert.equal(scoped?.comparison?.series[0]?.delta,direct.comparisons[0]?.delta);
  const focused = await loadFocusedCostChanges(f.db,{...options,currency:'USD',dimension:'projects',connectionId:'one'});
  assert.equal(focused.detailState,'ready');
  assert.equal(focused.comparisons[0]?.delta,'0.3');
  assert.equal((await loadCostChanges(f.db,{...options,period:'month'})).state,'unavailable');
});

test('OpenAI stops on raw receipt overflow even when ranking would normally collapse the inputs', async () => {
  using f = fixture('openai');
  f.connect();
  f.reading({date:'2026-12-04',amount:'0'});
  for (let index = 0; index < 511; index++) {
    f.reading({date:'2026-12-05',key:String(index),amount:'1',
      observedAt:new Date(Date.parse('2026-12-07T01:00:00.000Z')+index).toISOString()});
  }
  const options = {provider:'openai',period:'day',now:new Date('2026-12-07T15:00:00.000Z')} as const;
  assert.equal((await loadCostChanges(f.db,options)).state,'ready');
  f.reading({date:'2026-12-05',key:'overflow',amount:'999',observedAt:options.now.toISOString()});
  const exceeded = await loadCostChanges(f.db,options);
  assert.equal(exceeded.state,'too_many');
  assert.deepEqual(exceeded.comparisons,[]);
});

test('Cloudflare totals, product charges and historical shares reconcile across comparison views', async () => {
  using f = fixture('cloudflare');
  f.connect();
  const now = new Date('2026-12-02T12:00Z');
  const insert = f.sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES ('one',?,?,'account',?)`);
  const workers = 'cloudflare.daily_workers_billed_usage_cost';
  const anchor = midnight('2026-10-15');
  insert.run('2026-11-01',now.toISOString(),JSON.stringify([['USD',workers,'0',anchor]]));
  insert.run('2026-12-01',now.toISOString(),JSON.stringify([
    ['USD',workers,'6.000000000000000001',anchor],['USD','cloudflare.daily_other_billed_usage_cost','-1',anchor]
  ]));
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Project',5000,'2026-12-01')`);

  const options = {provider:'cloudflare',period:'monthToDate',now} as const;
  const full = await loadCostChanges(f.db,options);
  assert.equal(full.state,'ready');
  const [first] = full.comparisons;
  assert.equal(first?.previous,'0');
  assert.equal(first.current,'5.000000000000000001');
  assert.deepEqual(first.services.items,
    [{id:workers,label:'Workers',previous:'0',current:'6.000000000000000001',delta:'6.000000000000000001'}]);
  assert.deepEqual(first.services.residual,{previous:'0',current:'-1',delta:'-1'});
  assert.equal(first.projects.items[0]?.current,'2.5000000000000000005');

  const [overview] = await loadDashboardCostComparison(f.db,{now,connections:[{providerId:'cloudflare'}],includeBreakdown:true});
  assert.equal(overview?.comparisons[0]?.current,first.current);
  assert.deepEqual(overview?.breakdowns?.USD?.services,{state:'ready',other:null,...first.services});
  const focused = await loadFocusedCostChanges(f.db,{...options,dimension:'services',currency:'USD',connectionId:'one'});
  assert.equal(focused.detailState,'ready');
  assert.deepEqual(focused.comparisons[0]?.services,first.services);

  f.connect('two');
  assert.equal((await loadCostChanges(f.db,options)).state,'ambiguous_scope');
  assert.deepEqual(await loadCostChanges(f.db,{...options,connectionId:'one'}),full);
});

test('Cloudflare zone changes reconcile to the same signed native amounts without transferring unattributed charges', async () => {
  using f = fixture('cloudflare');
  const asOf = new Date('2026-12-03T12:00:00Z');
  const date = '2026-12-02';
  const older = '2026-12-01';
  const anchor = midnight('2026-11-15');
  const zoneA = 'a'.repeat(32);
  const zoneB = 'b'.repeat(32);
  const charges = (usd:string) => JSON.stringify([
    ['USD','cloudflare.daily_workers_billed_usage_cost',usd,anchor],
    ['EUR','cloudflare.daily_workers_billed_usage_cost','0',anchor]
  ]);
  const put = f.sql.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges,zone_charges) VALUES (?,?,?,'payer',?,?)`);
  const previousZones = JSON.stringify([['EUR','0',[]],['USD','2',[[zoneA,'old.example','3']]]]);
  const currentZones = JSON.stringify([['EUR','0',[]],['USD','-1.01',[[zoneA,'new.example','7.010000000000000001'],[zoneB,'second.example','0']]]]);
  f.connect();
  put.run('one',older,'2026-12-02T12:00:00.000Z',charges('5'),previousZones);
  put.run('one',date,'2026-12-03T08:00:00.000Z',charges('6.000000000000000001'),currentZones);
  const settings = {provider:'cloudflare',period:'day',now:asOf,connectionId:'one'} as const;
  const report = await loadCostChanges(f.db,settings);
  const [eur, usd] = report.comparisons;
  assert.equal(eur?.cloudflareZoneCoverage,'complete');
  assert.deepEqual(eur?.resources.items,[]);
  assert.equal(usd?.cloudflareZoneCoverage,'complete');
  assert.deepEqual(usd?.resources,{
    items:[{id:'zone/'+zoneA,label:'new.example',current:'7.010000000000000001',previous:'3',delta:'4.010000000000000001'},
      {id:'zone/'+zoneB,label:'second.example',current:'0',previous:'0',delta:'0'}],
    residual:{current:'-1.01',previous:'2',delta:'-3.01'}
  });
  assert.equal(usd?.delta,'1.000000000000000001');
  f.connect('duplicate');
  put.run('duplicate',date,'2026-12-03T09:00:00.000Z',charges('6.000000000000000001'),JSON.stringify([
    ['EUR','0',[]],['USD','-2.01',[[zoneA,'new.example','8.010000000000000001']]]
  ]));
  const conflicting = await loadCostChanges(f.db,settings);
  assert.equal(conflicting.comparisons[0]?.cloudflareZoneCoverage,'complete');
  assert.equal(conflicting.comparisons[1]?.cloudflareZoneCoverage,'unavailable');
  assert.deepEqual(conflicting.comparisons[1]?.services,usd?.services);
  f.sql.prepare(`UPDATE cloudflare_daily_billing_receipts SET zone_charges=? WHERE connection_id='duplicate'`)
    .run(JSON.stringify([['EUR','0',[]],['USD','-1.010',[[zoneB,'second.example','0'],[zoneA,'renamed.example','7.010000000000000001']]]]));
  assert.equal((await loadCostChanges(f.db,settings)).comparisons[1]?.cloudflareZoneCoverage,'complete');
  const altered = JSON.parse(currentZones);
  altered.push(['USD','6.000000000000000001',[]]);
  f.sql.prepare(`UPDATE cloudflare_daily_billing_receipts SET zone_charges=? WHERE connection_id='duplicate'`).run(JSON.stringify(altered));
  assert.equal((await loadCostChanges(f.db,settings)).comparisons[1]?.cloudflareZoneCoverage,'unavailable');
  altered.pop();
  altered[1][2].push('malformed zone');
  f.sql.prepare(`UPDATE cloudflare_daily_billing_receipts SET zone_charges=? WHERE connection_id='duplicate'`).run(JSON.stringify(altered));
  assert.equal((await loadCostChanges(f.db,settings)).comparisons[1]?.cloudflareZoneCoverage,'unavailable');
  altered[1][2].pop();
  altered[1][2][1][2] = '0..0';
  f.sql.prepare(`UPDATE cloudflare_daily_billing_receipts SET zone_charges=? WHERE connection_id='duplicate'`).run(JSON.stringify(altered));
  assert.equal((await loadCostChanges(f.db,settings)).comparisons[1]?.cloudflareZoneCoverage,'unavailable');
  put.run('one',date,'2026-12-03T10:00:00.000Z',charges('6.000000000000000001'),null);
  const legacy = await loadCostChanges(f.db,settings);
  assert.equal(legacy.comparisons[1]?.cloudflareZoneCoverage,'unavailable');
  assert.equal(legacy.comparisons[1]?.current,usd?.current);
});

test('a wide Cloudflare report preserves existing allocations when optional zone statuses exceed its byte budget', async () => {
  using f = fixture('cloudflare');
  f.connect();
  const observed = midnight('2026-12-03');
  const currencies = Intl.supportedValuesOf('currency').slice(0,85);
  const charges = JSON.stringify(currencies.map(currency=>[currency,'cloudflare.daily_billed_usage_cost','1',midnight('2026-12-01'),false]));
  const receipt = f.sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES ('one',?,?,'payer',?)`);
  for (const date of ['2026-12-01','2026-12-02']) receipt.run(date,observed,charges);
  const record = f.sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one',?,?,1000,'2026-11-01')`);
  for (let i=0; i<5; i++) record.run(String(i),'Historical project '+i);
  const report = await loadCostChanges(f.db,{provider:'cloudflare',period:'day',now:new Date(observed)});
  assert.equal(report.state,'ready');
  assert.equal(report.comparisons.length,currencies.length);
  assert.ok(report.comparisons.every(row=>row.projects.items.length === 5 && row.cloudflareZoneCoverage === undefined));
  assert.ok(new TextEncoder().encode(JSON.stringify(report)).byteLength <= 64*1024);
});

test('OCI detail and overview wait for eligible days in the current UTC month', async () => {
  using f = fixture('oci');
  f.connect();
  for (const wallDate of ['2026-12-01T12:00Z','2026-12-03T00:10:00+09:00','2026-12-03T23:59Z']) {
    const now = new Date(wallDate);
    const detail = await loadCostChanges(f.db,{provider:'oci',period:'monthToDate',now});
    assert.equal(detail.state,'unavailable');
    assert.equal(detail.windows,null);
    assert.equal(detail.connection?.id,'one');
    const reports = await loadDashboardCostComparison(f.db,{now,connections:[{providerId:'oci'}]});
    assert.deepEqual(reports,[{
      provider:'oci',connection:null,windows:null,state:'waiting_for_period',comparisons:[],gaps:[],more:false
    }]);
  }
  assert.equal(f.queries.length,3);
  assert.ok(f.queries.every(query=>query.includes('FROM connections') && query.includes('LIMIT 2') && !query.includes('cost_records')));
});

test('the dashboard uses one native ledger read per listed comparison provider, with exact detail parity', async () => {
  using f = fixture('oci');
  f.connect();
  const asOf = new Date('2026-12-04T15:00Z');
  for (const [currency, previous, current] of [
    ['USD','8000000000000000.000000000000000008','9000000000000000.000000000000000009'],
    ['EUR','0','0'],
    ['JPY','-2','-4']
  ] as const) {
    f.reading({date:'2026-11-01',key:'prior-' + currency,amount:previous,currency,observedAt:asOf.toISOString()});
    f.reading({date:'2026-12-01',key:'current-' + currency,amount:current,currency,observedAt:asOf.toISOString()});
  }
  f.reading({date:'2026-12-01',key:'gap',amount:'5',currency:'GBP',observedAt:asOf.toISOString()});
  f.reading({date:'2026-12-02',key:'still-open',amount:'90',observedAt:asOf.toISOString()});
  const reports = await loadDashboardCostComparison(f.db,{now:asOf,connections:[
    {providerId:'oci'},{providerId:'anthropic'},{providerId:'oci'},{providerId:'vercel'},{providerId:'stripe'}
  ]});
  assert.equal(f.queries.length,3);
  assert.ok(f.queries.every(query => query.includes('cost_records') && query.includes('LIMIT 513') &&
    !/project_allocation|oci_cost_detail_receipts|fx_ecb/.test(query)));
  assert.equal(reports.length,3);
  assert.equal(reports.find(row => row.provider === 'vercel')?.state,'no_connection');
  const report = reports.find(row => row.provider === 'oci')!;
  const absent = reports.find(row => row.provider === 'anthropic')!;
  assert.equal(absent.state,'no_connection');
  assert.equal(report.state,'ready');
  assert.deepEqual(report.connection,{id:'one',label:'one'});
  assert.deepEqual(report.comparisons,[
    {currency:'EUR',current:'0',previous:'0',delta:'0',relativeChange:null,samples:[
      {date:'2026-11-01',amount:'0'},{date:'2026-12-01',amount:'0'}]},
    {currency:'JPY',current:'-4',previous:'-2',delta:'-2',relativeChange:null,samples:[
      {date:'2026-11-01',amount:'-2'},{date:'2026-12-01',amount:'-4'}]},
    {currency:'USD',current:'9000000000000000.000000000000000009',previous:'8000000000000000.000000000000000008',
      delta:'1000000000000000.000000000000000001',relativeChange:'0.125',samples:[
        {date:'2026-11-01',amount:'8000000000000000.000000000000000008'},
        {date:'2026-12-01',amount:'9000000000000000.000000000000000009'}]}
  ]);
  assert.deepEqual(report.gaps,[{currency:'GBP',currentObservedDays:1,previousObservedDays:0}]);
  assert.equal(report.more,false);
  const detailed = await loadCostChanges(f.db,{provider:'oci',period:'monthToDate',now:asOf});
  assert.deepEqual(report.windows,detailed.windows);
  assert.deepEqual(report.gaps,detailed.gaps);
  const native = ({currency,current,previous,delta}:typeof report.comparisons[number]) => ({currency,current,previous,delta});
  assert.deepEqual(report.comparisons.map(native),detailed.comparisons.map(({currency,current,previous,delta}) => ({currency,current,previous,delta})));
});

test('the dashboard preserves missing and ambiguous account evidence without chart values', async () => {
  using f = fixture('anthropic');
  const now = new Date('2026-12-02T15:00Z');
  const connections = [{providerId:'anthropic'}];
  assert.deepEqual(await loadDashboardCostComparison(f.db,{now,connections:[]}),[]);
  assert.equal(f.queries.length,0);
  f.connect();
  f.reading({date:'2026-12-01',amount:'0',observedAt:now.toISOString()});
  const [unavailable] = await loadDashboardCostComparison(f.db,{now,connections});
  assert.equal(unavailable?.state,'unavailable');
  assert.deepEqual(unavailable?.gaps,[{currency:'USD',currentObservedDays:1,previousObservedDays:0}]);
  assert.deepEqual(unavailable?.comparisons,[]);
  f.connect('two');
  const [ambiguous] = await loadDashboardCostComparison(f.db,{now,connections});
  assert.equal(ambiguous?.state,'ambiguous_scope');
  assert.equal(ambiguous?.connection,null);
  assert.deepEqual(ambiguous?.comparisons,[]);
});

test('the dashboard caps currencies while retaining exact totals and complete chart series', async () => {
  using f = fixture('oci');
  f.connect();
  const now = new Date('2026-12-31T12:00Z');
  const observedAt = now.toISOString();
  const amount = '1' + '0'.repeat(223) + '.5';
  const pairs = ['AUD','CAD','CHF','EUR','GBP','JPY','NOK','USD'];
  for (const currency of pairs) {
    for (const month of ['2026-11','2026-12']) {
      for (let day = 1; day <= 28; day++) {
        const date = month + '-' + String(day).padStart(2,'0');
        f.reading({date,key:currency + date,amount,currency,observedAt});
      }
    }
  }
  const reports = await loadDashboardCostComparison(f.db,{now,connections:[{providerId:'oci'}]});
  const [report] = reports;
  assert.equal(report?.state,'ready');
  assert.equal(report?.more,true);
  assert.equal(report?.comparisons.length,6);
  assert.ok(Buffer.byteLength(JSON.stringify(reports)) <= 64 * 1024);
  assert.ok(report.comparisons.some(row => row.samples.length === 0));
  for (const row of report.comparisons) {
    assert.equal(row.delta,'0');
    assert.equal(row.current,'28' + '0'.repeat(221) + '14');
    assert.equal(row.previous,row.current);
    assert.ok(row.samples.length === 0 || row.samples.length === 56);
  }
});

test('dashboard project preview follows the historical rule on each charge day and reconciles to signed native totals', async () => {
  using f = fixture('anthropic');
  f.connect();
  const now = new Date('2026-12-02T12:00Z');
  const options = {now,connections:[{providerId:'anthropic'}]};
  f.reading({date:'2026-11-01',amount:'20',observedAt:now.toISOString()});
  f.reading({date:'2026-12-01',amount:'-8',observedAt:now.toISOString()});
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES ('one','alpha','Former',5000,'2026-01-01','2026-12-01'),('one','alpha','Current',2500,'2026-12-01',NULL)`);
  const [baseline] = await loadDashboardCostComparison(f.db,options);
  assert.equal('breakdowns' in baseline!,false);
  const [report] = await loadDashboardCostComparison(f.db,{...options,includeBreakdown:true});
  assert.deepEqual(report?.comparisons,baseline?.comparisons);
  assert.deepEqual(report?.breakdowns?.USD,{
    projects:{state:'ready',items:[{id:'alpha',label:'Current',current:'-2',previous:'10',delta:'-12'}],
      other:null,residual:{current:'-6',previous:'10',delta:'-16'}},
    services:{state:'unsupported'}
  });
  const detail = await loadCostChanges(f.db,{provider:'anthropic',period:'monthToDate',now});
  const projects = report.breakdowns.USD.projects;
  assert.equal(projects.state,'ready');
  assert.deepEqual(projects.items,detail.comparisons[0]?.projects.items);
  assert.deepEqual(projects.residual,detail.comparisons[0]?.projects.residual);
});

test('dashboard services rank exact spend and refunds independently, with other attributed costs separate from the residual', async () => {
  using f = fixture('oci');
  f.connect();
  const now = new Date('2026-12-04T12:00Z');
  const receipt = now.toISOString();
  const options = {now,connections:[{providerId:'oci'}],includeBreakdown:true};
  // A and B differ beyond double precision. The latest spend and absolute change leaders are disjoint.
  const previous = ['3','3','10','-20','50','60','70'];
  const current = ['3','3.000000000000000001','10','-20','0','1','2'];
  for (const [date,amount,values] of [['2026-11-01','180',previous],['2026-12-01','0',current]] as const) {
    f.reading({date,amount,observedAt:receipt});
    f.snapshot(date,receipt,values.map((value,i) => ['service','service/'+ 'ABCDEFG'[i],value]));
  }
  const [report] = await loadDashboardCostComparison(f.db,options);
  const services = report?.breakdowns?.USD?.services;
  assert.equal(services?.state,'ready');
  assert.deepEqual(services.items.map(row => row.id),['service/D','service/C','service/B','service/G','service/F','service/E']);
  assert.deepEqual(services.other,{current:'3',previous:'3',delta:'0'});
  assert.deepEqual(services.residual,{current:'0.999999999999999999',previous:'4',delta:'-3.000000000000000001'});
  const full = await loadCostChanges(f.db,{provider:'oci',period:'monthToDate',now});
  assert.deepEqual(services.residual,full.comparisons[0]?.services.residual);
  for (const row of services.items) assert.deepEqual(row,full.comparisons[0]?.services.items.find(item => item.id === row.id));
});

test('dashboard OCI detail follows the selected receipt and handles missing, conflicting and limited detail per currency', async () => {
  using f = fixture('oci');
  f.connect();
  const now = new Date('2026-12-04T12:00Z');
  const receipt = now.toISOString();
  const options = {now,connections:[{providerId:'oci'}],includeBreakdown:true};
  for (const date of ['2026-11-01','2026-12-01']) {
    for (const currency of ['USD','JPY']) f.reading({date,key:date+currency,currency,amount:'7',observedAt:receipt});
    f.snapshot(date+'JPY',receipt,null);
    f.detail(date,'oci.daily_service_cost','service/Compute','7',receipt);
  }
  f.reading({date:'2026-12-01',key:'gap',currency:'EUR',amount:'3',observedAt:receipt});
  const load = async () => (await loadDashboardCostComparison(f.db,options))[0]!;
  let report = await load();
  assert.deepEqual(Object.keys(report.breakdowns!).sort(),['JPY','USD']);
  assert.deepEqual(report.breakdowns!.JPY.services,{state:'unavailable'});
  assert.deepEqual(report.breakdowns!.USD.services,{state:'ready',items:[
    {id:'service/Compute',label:'Compute',previous:'7',current:'7',delta:'0'}
  ],other:null,residual:{current:'0',previous:'0',delta:'0'}});
  f.detail('2026-12-01','oci.daily_service_cost','service/Compute','8',receipt,true);
  f.detail('2026-12-01','oci.daily_service_cost','service/Storage','1',receipt);
  assert.deepEqual((await load()).breakdowns!.USD.services,{state:'unavailable'});
  f.snapshot('2026-12-01USD',receipt,[]);
  assert.deepEqual((await load()).breakdowns!.USD.services,{state:'unavailable'});
  f.snapshot('2026-12-01USD',receipt,[['service','service/Compute','0']]);
  report = await load();
  assert.equal(report.breakdowns!.USD.services.state,'ready');
  const corrected = new Date('2026-12-04T13:00Z');
  f.reading({date:'2026-12-01',key:'corrected',amount:'2',observedAt:corrected.toISOString()});
  const [changed] = await loadDashboardCostComparison(f.db,{...options,now:corrected});
  assert.deepEqual(changed?.breakdowns?.USD?.services,{state:'unavailable'});
  assert.equal(changed?.comparisons[0]?.delta,'-5');
  f.connect('two');
  const ambiguous = await load();
  assert.equal(ambiguous.state,'ambiguous_scope');
  assert.deepEqual(Object.keys(ambiguous.breakdowns ?? {}),[]);
});

test('dashboard keeps chart and service evidence when historical project rules exceed the bound or cannot be read', async () => {
  using f = fixture('oci');
  f.connect();
  const now = new Date('2026-12-04T12:00Z');
  const receipt = now.toISOString();
  const options = {now,connections:[{providerId:'oci'}],includeBreakdown:true};
  for (const date of ['2026-11-01','2026-12-01']) {
    f.reading({date,amount:'0',observedAt:receipt});
    f.snapshot(date,receipt,[['service','service/Compute','0']]);
  }
  f.sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 129)
    INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    SELECT 'one','id' || id,'Name ' || id,1,'2026-12-01' FROM ids`);
  const [report] = await loadDashboardCostComparison(f.db,options);
  assert.equal(report?.comparisons[0]?.samples.length,2);
  assert.deepEqual(report?.breakdowns?.USD?.projects,{state:'too_many'});
  assert.equal(report?.breakdowns?.USD?.services.state,'ready');
  const full=await loadCostChanges(f.db,{provider:'oci',period:'monthToDate',now});
  assert.equal(full.state,'ready');
  assert.deepEqual(full.comparisons[0]?.projects,{items:[],residual:{current:'0',previous:'0',delta:'0'}});
  f.sql.exec('DROP TABLE project_allocation_history');
  const [unavailable] = await loadDashboardCostComparison(f.db,options);
  assert.deepEqual(unavailable?.breakdowns?.USD?.projects,{state:'unavailable'});
  assert.deepEqual(unavailable?.breakdowns?.USD?.services,report.breakdowns.USD.services);
  assert.deepEqual(unavailable?.comparisons,report.comparisons);
});

test('dashboard detail row and byte limits withhold only the affected preview, preserving chart samples', async () => {
  using f = fixture('oci');
  f.connect();
  const now = new Date('2026-12-04T12:00Z');
  const receipt = now.toISOString();
  const options = {now,connections:[{providerId:'oci'}]};
  for (const date of ['2026-11-01','2026-12-01']) {
    f.reading({date,amount:'-1',observedAt:receipt});
    f.snapshot(date,receipt,Array.from({length:200},(_,i) => ['service','service/'+i,'0']));
  }
  const [baseline] = await loadDashboardCostComparison(f.db,options);
  const load = async () => (await loadDashboardCostComparison(f.db,{...options,includeBreakdown:true}))[0]!;
  let report = await load();
  assert.deepEqual(report.breakdowns?.USD?.services,{state:'too_many'});
  assert.equal(report.breakdowns?.USD?.projects.state,'ready');
  for (const date of ['2026-11-01','2026-12-01']) {
    f.snapshot(date,receipt,Array.from({length:65},(_,i) => ['service','service/'+ 'x'.repeat(1350)+i,'0']));
  }
  assert.deepEqual((await load()).breakdowns?.USD?.services,{state:'too_many'});
  for (const date of ['2026-11-01','2026-12-01']) f.snapshot(date,receipt,[['service','service/'+ 'あ'.repeat(8200),'0']]);
  report = await load();
  assert.deepEqual(report.breakdowns?.USD?.services,{state:'too_many'});
  assert.equal(report.breakdowns?.USD?.projects.state,'ready');
  assert.deepEqual(report.comparisons,baseline?.comparisons);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 32766);
});

test('dashboard withholds service preview when exact snapshots exceed the raw JSON budget before resource filtering', async () => {
  using f = fixture('oci');
  f.connect();
  for (const date of ['2026-11-01','2026-11-02','2026-11-03','2026-12-01','2026-12-02','2026-12-03']) {
    f.reading({date,amount:'0'});
    f.snapshot(date,now.toISOString(),[['service','service/Compute','0'],['resource','resource/'+ 'r'.repeat(400000),'0']]);
  }
  const [report] = await loadDashboardCostComparison(f.db,{now,connections:[{providerId:'oci'}],includeBreakdown:true});
  assert.equal(report?.state,'ready');
  assert.deepEqual(report?.breakdowns?.USD?.services,{state:'too_many'});
  assert.equal(report?.breakdowns?.USD?.projects.state,'ready');
});

test('focused cost evidence opens the selected OCI currency even if the general report drops all details', async () => {
  using f = fixture('oci');
  f.connect();
  const now = new Date('2026-12-04T12:00Z');
  const receipt = now.toISOString();
  for (const date of ['2026-11-01','2026-12-01']) {
    for (const currency of ['JPY','USD']) f.reading({date,key:date+currency,currency,amount:'20',observedAt:receipt});
    f.snapshot(date+'JPY',receipt,null);
    f.snapshot(date+'USD',receipt,Array.from({length:8},(_,i) => ['service','service/'+i,'2']));
  }
  const options = {provider:'oci',now,period:'monthToDate'} as const;
  const general = await loadCostChanges(f.db,options);
  assert.deepEqual(general.comparisons.find(row => row.currency === 'USD')?.services.items,[]);
  const start = f.queries.length;
  const report = await loadFocusedCostChanges(f.db,{...options,currency:'USD',dimension:'services'});
  assert.equal(report.state,'ready');
  assert.equal(report.detailState,'ready');
  assert.deepEqual(report.comparisons.map(row => row.currency),['USD']);
  assert.equal(report.comparisons[0]?.services.items.length,8);
  assert.deepEqual(report.comparisons[0]?.services.residual,{current:'4',previous:'4',delta:'0'});
  assert.ok(f.queries.slice(start).every(query => !/project_allocation_history|fx_ecb/.test(query)));
  const partial = await loadFocusedCostChanges(f.db,{...options,currency:'JPY',dimension:'services'});
  assert.equal(partial.state,'ready');
  assert.equal(partial.detailState,'unavailable');
  assert.equal(partial.comparisons[0]?.current,'20');
  for (const date of ['2026-11-01','2026-12-01']) {
    f.snapshot(date+'USD',receipt,Array.from({length:70},(_,i) => ['service','service/'+ 'a'.repeat(500)+i,'2']));
  }
  const large = await loadFocusedCostChanges(f.db,{...options,currency:'USD',dimension:'services'});
  assert.equal(large.state,'ready');
  assert.equal(large.detailState,'too_many');
  assert.deepEqual(large.comparisons[0]?.services.items,[]);
  assert.equal(large.comparisons[0]?.previous,'20');
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 65536);
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Project',2500,'2026-12-01')`);
  const before = f.queries.length;
  const project = await loadFocusedCostChanges(f.db,{...options,currency:'USD',dimension:'projects'});
  assert.equal(project.detailState,'ready');
  assert.deepEqual(project.comparisons[0]?.projects.items,[{id:'p',label:'Project',current:'5',previous:'0',delta:'5'}]);
  assert.ok(f.queries.slice(before).every(query => !/oci_cost_detail_receipts|fx_ecb/.test(query)));
});

test('dashboard bounds project allocations across all displayed currencies and reads only visible, comparable service receipts', async () => {
  using f = fixture('oci');
  f.connect();
  const now = new Date('2026-12-31T12:00Z');
  const receipt = now.toISOString();
  for (const currency of ['AUD','CAD','CHF','EUR','GBP','JPY','USD']) {
    for (const month of ['2026-11','2026-12']) for (let day = 1; day <= 28; day++) {
      const date = month + '-' + String(day).padStart(2,'0');
      f.reading({date,key:date+currency,currency,amount:'1',observedAt:receipt});
    }
  }
  f.sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 35)
    INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    SELECT 'one','id' || id,'Name ' || id,1,'2026-01-01' FROM ids`);
  const options = {now,connections:[{providerId:'oci'}]};
  const [baseline] = await loadDashboardCostComparison(f.db,options);
  const [report] = await loadDashboardCostComparison(f.db,{...options,includeBreakdown:true});
  assert.deepEqual(report?.comparisons,baseline?.comparisons);
  assert.deepEqual(Object.keys(report!.breakdowns!),['AUD','CAD','CHF','EUR','GBP','JPY']);
  assert.deepEqual(Object.values(report!.breakdowns!).map(entry => entry.projects.state),
    ['ready','ready','too_many','too_many','too_many','too_many']);
  assert.equal(f.queries.filter(query => query.includes('project_allocation_history')).length,1);
  assert.equal(f.queries.filter(query => query.includes('oci_cost_detail_receipts')).length,6);
});

test('the dashboard surfaces ledger overflow without summarizing the incomplete result', async () => {
  using f = fixture('oci');
  f.connect();
  for (let revision = 0; revision < 513; revision++) {
    f.reading({date:'2026-12-01',key:'receipt-' + revision,amount:'0'});
  }
  const [report] = await loadDashboardCostComparison(f.db,{now,connections:[{providerId:'oci'}]});
  assert.equal(report?.state,'too_many');
  assert.equal(report?.more,true);
  assert.deepEqual(report?.comparisons,[]);
  assert.deepEqual(report?.gaps,[]);
  assert.equal(f.queries.length,1);
});

test('latest Anthropic revisions, reported zero, negative costs and historical project weights reconcile exactly', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'0'});
  f.reading({date:'2026-12-05',amount:'2'});
  f.reading({date:'2026-12-05',key:'correction',amount:'-0.1234567890123456789',revision:'2026-12-06T12:00:00.000Z'});
  f.reading({date:'2026-12-06',amount:'99',revision:null});
  f.reading({date:'2026-12-05',key:'euros',currency:'EUR',amount:'102'});
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES ('one','x','Former project',5000,'2026-01-01T00:00:00.000Z','2026-12-05T00:00:00.000Z'),
      ('one','x','Current project',2500,'2026-12-05T00:00:00.000Z',NULL)`);
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.comparisons.map(({currency,current,previous,delta}) => ({currency,current,previous,delta})),
    [{currency:'USD',current:'-0.1234567890123456789',previous:'0',delta:'-0.1234567890123456789'}]);
  const {projects} = report.comparisons[0]!;
  assert.deepEqual(projects.items,[{id:'x',label:'Current project',current:'-0.030864197253086419725',previous:'0',
    delta:'-0.030864197253086419725'}]);
  assert.equal(projects.residual.delta,'-0.092592591759259259175');
});

test('an incompatible or partial newer report cannot resurrect an earlier eligible revision', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'10'});
  f.reading({date:'2026-12-05',amount:'100'});
  f.reading({date:'2026-12-05',key:'fallback',amount:'200',source:'legacy',revision:'2026-12-06T14:00:00.000Z'});
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now});
  assert.equal(report.state,'unavailable');
  assert.deepEqual(report.comparisons,[]);
  assert.deepEqual(report.gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
  f.connect('two');
  assert.equal((await loadCostChanges(f.db,{provider:'anthropic',period:'day',now})).state,'ambiguous_scope');
});

test('attributes exchange-rate changes using each charge day and the prior period closing rate', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'-1.1'});
  f.reading({date:'2026-12-05',amount:'2.3'});
  f.sql.exec(`INSERT INTO fx_ecb_refresh VALUES (1, ${now.getTime() + 60000});
    INSERT INTO fx_ecb_days VALUES
      ('2026-12-04','{"EUR":"1","USD":"2","JPY":"220"}'),
      ('2026-12-05','{"EUR":"1","USD":"2","JPY":"240"}'),
      ('2026-12-06','{"EUR":"1","USD":"2","JPY":"270"}');`);
  const result = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'JPY'});
  assert.equal(result.comparisons[0]?.delta,'3.4');
  assert.deepEqual(result.fx,{
    currency:'JPY',state:'ready',comparisons:[{
      currency:'USD',state:'ready',previous:'-121',current:'276',delta:'397',constantRateDelta:'374',fxEffect:'23',
      referenceDate:'2026-12-04',rates:[
        {date:'2026-12-04',rateDate:'2026-12-04',rate:'110',source:'European Central Bank (ECB)'},
        {date:'2026-12-05',rateDate:'2026-12-05',rate:'120',source:'European Central Bank (ECB)'}
      ]
    }]
  });
  const same = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'USD'});
  assert.deepEqual(same.fx,{currency:'USD',state:'ready',comparisons:[]});
});

test('uses a prior dated rate only when recent and retains original totals for missing rates', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'0'});
  f.reading({date:'2026-12-05',amount:'2'});
  f.sql.exec(`INSERT INTO fx_ecb_refresh VALUES (1, ${now.getTime() + 60000});
    INSERT INTO fx_ecb_days VALUES ('2026-11-27','{"EUR":"1","USD":"2"}')`);
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'EUR'});
  assert.equal(report.comparisons[0]?.delta,'2');
  assert.deepEqual(report.fx?.comparisons,[{currency:'USD',state:'missing_rate',missingDates:['2026-12-05']}]);
  f.sql.exec(`INSERT INTO fx_ecb_days VALUES ('2026-12-04','{"EUR":"1","USD":"2"}')`);
  const recovered = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'EUR'});
  const converted = recovered.fx?.comparisons[0];
  assert.equal(converted?.state,'ready');
  if (converted?.state !== 'ready') throw new Error('Missing conversion');
  assert.equal(converted.rates[1]?.rateDate,'2026-12-04');
  assert.equal(converted.fxEffect,'0');
});

test('compares every actual day across unequal closed months', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.sql.exec(`INSERT INTO fx_ecb_refresh VALUES (1, ${now.getTime() + 60000})`);
  const ecb = f.sql.prepare('INSERT INTO fx_ecb_days VALUES (?,?)');
  for (let day = Date.parse('2026-10-01'); day < Date.parse('2026-12-01'); day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0,10);
    const october = date < '2026-11-01';
    f.reading({date,amount:'1'});
    ecb.run(date,JSON.stringify({EUR:'1',USD:october ? '1' : '2'}));
  }
  const result = await loadCostChanges(f.db,{provider:'anthropic',period:'month',now,displayCurrency:'EUR'});
  const converted = result.fx?.comparisons[0];
  assert.equal(converted?.state,'ready');
  if (converted?.state !== 'ready') throw new Error('Missing conversion');
  assert.equal(converted.rates.length,61);
  assert.equal(converted.referenceDate,'2026-10-31');
  assert.equal(converted.previous,'31');
  assert.equal(converted.current,'15');
  assert.equal(converted.delta,'-16');
  assert.equal(converted.constantRateDelta,'-1');
  assert.equal(converted.fxEffect,'-15');
});

test('OCI uses the delayed UTC day and same-receipt detail with disjoint service, resource and project totals', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13'});
  f.reading({date:'2026-12-04',amount:'99'});
  f.reading({date:'2026-12-03',key:'jpy-current',currency:'JPY',amount:'0'});
  f.reading({date:'2026-12-02',key:'jpy-previous',currency:'JPY',amount:'1'});
  f.detail('2026-12-02','oci.daily_service_cost','service/Compute','5');
  f.detail('2026-12-03','oci.daily_service_cost','service/Compute','7');
  f.detail('2026-12-02','oci.daily_resource_cost','resource/vol%2F1','0');
  f.detail('2026-12-03','oci.daily_resource_cost','resource/vol%2F1','3');
  f.detail('2026-12-03','oci.daily_resource_cost','resource/outdated','10','2026-12-05T12:00:00.000Z');
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.windows?.current,{start:'2026-12-03',end:'2026-12-04'});
  const usd = report.comparisons.find(({currency}) => currency === 'USD')!;
  assert.equal(usd.delta,'3');
  assert.deepEqual(usd.services.items,[{id:'service/Compute',label:'Compute',current:'7',previous:'5',delta:'2'}]);
  assert.deepEqual(usd.resources.items,[{id:'resource/vol%2F1',label:'vol/1',current:'3',previous:'0',delta:'3'}]);
  assert.equal(usd.services.residual.delta,'1');
  assert.equal(usd.resources.residual.delta,'0');
  assert.equal(usd.projects.residual.delta,'3');
  assert.equal(report.comparisons.find(({currency}) => currency === 'JPY')?.delta,'-1');
});

const ociDay='2026-12-03';
const ociPrevious='2026-12-02';
const ociOptions={provider:'oci',period:'day',now} as const;
const ociPayer='a'.repeat(64);
const ociOtherPayer='b'.repeat(64);

function ociReported(f:ReturnType<typeof fixture>,id:string,date:string,amount:string,observedAt=now.toISOString(),
  account=ociPayer,currency='USD') {
  const key=JSON.stringify(['oci.daily_cost','account',currency,midnight(date),tomorrow(date)]);
  const {changes}=f.sql.prepare(`UPDATE cost_records SET reported_cost=?,observed_at=?,billing_account_key=?
    WHERE connection_id=? AND source_record_key=?`).run(amount,observedAt,account,id,key);
  if (!changes) f.reading({id,date,amount,observedAt,account,currency,key});
}

test('explicit OCI selection limits the account, historic allocation and details to one connection',async()=>{
  using f=fixture('oci');
  f.connect();
  f.connect('two');
  f.sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('other-provider','openai','Other','connected','2026-01-01',0);
    INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','selected','Selected project',5000,'2026-12-03'),
           ('two','neighbor','Neighbor project',5000,'2026-12-02');`);
  ociReported(f,'one',ociPrevious,'10');
  ociReported(f,'one',ociDay,'13');
  ociReported(f,'one','2026-12-04','999');
  ociReported(f,'two',ociPrevious,'0',now.toISOString(),ociOtherPayer);
  ociReported(f,'two',ociDay,'-0.125',now.toISOString(),ociOtherPayer);
  f.detail(ociPrevious,'oci.daily_service_cost','service/Compute','3');
  f.detail(ociDay,'oci.daily_service_cost','service/Compute','4');
  f.detail(ociDay,'oci.daily_service_cost','service/Neighbor','777');
  f.sql.exec("UPDATE observations SET connection_id='two' WHERE resource_id='service/Neighbor'");
  const read=(connectionId?:string)=>loadCostChanges(f.db,{...ociOptions,connectionId});
  const first=await read('one');
  assert.equal(first.state,'ready');
  assert.equal(first.connection?.id,'one');
  assert.deepEqual(first.comparisons.map(row=>[row.previous,row.current,row.delta]),[['10','13','3']]);
  assert.deepEqual(first.comparisons[0]?.services.items.map(({id})=>id),['service/Compute']);
  assert.deepEqual(first.comparisons[0]?.projects.items.map(({id,delta})=>[id,delta]),[['selected','6.5']]);
  const detail=await loadFocusedCostChanges(f.db,{...ociOptions,connectionId:'one',currency:'USD',dimension:'services'});
  assert.equal(detail.detailState,'ready');
  assert.deepEqual(detail.comparisons[0]?.services,first.comparisons[0]?.services);
  const second=await read('two');
  assert.deepEqual(second.comparisons.map(({previous,current,delta})=>[previous,current,delta]),[['0','-0.125','-0.125']]);
  assert.equal((await read()).state,'ambiguous_scope');
  assert.equal((await read('missing')).state,'no_connection');
  assert.equal((await read('other-provider')).state,'no_connection');
  const waiting={...ociOptions,period:'monthToDate',now:new Date('2026-12-02T00:00:00.000Z')} as const;
  assert.equal((await loadCostChanges(f.db,{...waiting,connectionId:'missing'})).state,'no_connection');
  assert.equal((await loadCostChanges(f.db,{...waiting,connectionId:'one'})).connection?.id,'one');
  f.sql.prepare(`UPDATE cost_records SET billing_account_key=? WHERE connection_id='one' AND charge_period_start=?`)
    .run(ociOtherPayer,midnight(ociDay));
  const mixed=await read('one');
  assert.equal(mixed.state,'ambiguous_scope');
  assert.equal(mixed.connection?.id,'one');
});

test('OCI month-start without a comparison window still resolves its bounded inventory',async()=>{
  using f=fixture('oci');
  const before={provider:'oci',period:'monthToDate',now:new Date('2026-12-02T00:00:00.000Z')} as const;
  const read=()=>loadCostChanges(f.db,before);
  assert.equal((await read()).state,'no_connection');
  f.connect();
  const only=await read();
  assert.equal(only.state,'unavailable');
  assert.equal(only.windows,null);
  assert.deepEqual(only.connection,{id:'one',label:'one'});
  f.connect('two');
  const many=await read();
  assert.equal(many.state,'ambiguous_scope');
  assert.equal(many.connection,null);
  assert.ok(f.queries.every(query=>query.includes('LIMIT 2')));
  const [overview]=await loadDashboardCostComparison(f.db,{now:before.now,connections:[{providerId:'oci'}]});
  assert.equal(overview?.state,'waiting_for_period');
});

test('OCI comparisons and scoped Overview veto proven peer corrections without borrowing amounts',async()=>{
  using f=fixture('oci');
  for (const id of ['one','same','unrelated','no-day-proof']) f.connect(id);
  const read=()=>loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  const overview=()=>readOverviewSpendEvidence(f.db,'oci','one',{start:ociPrevious,end:'2026-12-04'},now);
  const baseAt='2026-12-06T01:00:00.000Z';
  ociReported(f,'one',ociPrevious,'10',baseAt);
  ociReported(f,'one',ociDay,'13',baseAt);
  ociReported(f,'same',ociDay,'13.0',baseAt);
  ociReported(f,'unrelated',ociDay,'777','2026-12-06T14:00:00.000Z',ociOtherPayer);
  assert.equal((await read()).comparisons[0]?.delta,'3');

  const corrected='2026-12-06T02:00:00.000Z';
  ociReported(f,'same',ociDay,'99',corrected);
  assert.deepEqual((await read()).gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
  assert.deepEqual((await overview())?.rows.map(({amount})=>amount),['10']);
  ociReported(f,'one',ociDay,'0','2026-12-06T03:00:00.000Z');
  ociReported(f,'same',ociDay,'77','2026-12-06T15:00:00.001Z');
  assert.deepEqual((await read()).comparisons.map(({current,previous})=>[current,previous]),[['0','10']]);

  ociReported(f,'same',ociDay,'0','2026-12-06T04:00:00.000Z',ociPayer,'EUR');
  assert.equal((await read()).state,'unavailable');
  const absence=f.sql.prepare('INSERT INTO oci_cost_empty_receipts VALUES (?,?,?)');
  ociReported(f,'one',ociDay,'-1.000000000000000005','2026-12-06T06:00:00.000Z');
  absence.run('no-day-proof',ociDay,'2026-12-06T08:00:00.000Z');
  assert.equal((await read()).comparisons[0]?.current,'-1.000000000000000005');
  absence.run('same',ociDay,'2026-12-06T07:00:00.000Z');
  assert.equal((await read()).comparisons[0]?.current,'-1.000000000000000005');

  ociReported(f,'one',ociDay,'0','2026-12-06T08:00:00.000Z');
  assert.equal((await read()).comparisons[0]?.current,'0');
  absence.run('one',ociDay,'2026-12-06T09:00:00.000Z');
  assert.equal((await read()).state,'unavailable');
  f.sql.prepare(`DELETE FROM cost_records WHERE connection_id='one' AND charge_period_start=?`).run(midnight(ociDay));
  assert.deepEqual((await overview())?.rows.map(({amount})=>amount),['10']);
});

test('OCI withholds a proven peer currency partition mismatch even when the selected amount agrees',async()=>{
  using f=fixture('oci');
  f.connect();
  f.connect('peer');
  const earlier='2026-12-06T00:00:00.000Z';
  const selected='2026-12-06T01:00:00.000Z';
  const later='2026-12-06T02:00:00.000Z';
  ociReported(f,'one',ociPrevious,'10');
  ociReported(f,'one',ociPrevious,'1',now.toISOString(),ociPayer,'EUR');
  ociReported(f,'one',ociDay,'13',selected);
  ociReported(f,'peer',ociDay,'13',earlier);
  ociReported(f,'peer',ociDay,'5',earlier,ociPayer,'EUR');
  const read=()=>loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  assert.equal((await read()).comparisons[0]?.delta,'3');

  ociReported(f,'peer',ociDay,'13.0',selected);
  assert.equal((await read()).comparisons[0]?.delta,'3');
  ociReported(f,'peer',ociDay,'5',selected,ociPayer,'EUR');
  assert.equal((await read()).state,'unavailable');
  ociReported(f,'peer',ociDay,'13.0',later);
  ociReported(f,'peer',ociDay,'5',later,ociPayer,'EUR');
  assert.equal((await read()).state,'unavailable');
  ociReported(f,'one',ociDay,'13',later);
  ociReported(f,'one',ociDay,'5.00',later,ociPayer,'EUR');
  assert.deepEqual((await read()).comparisons.map(({currency,delta})=>[currency,delta]),[['EUR','4'],['USD','3']]);
});

test('an unverified OCI peer receipt preserves the previous coherent conflict without certifying a partial partition',async()=>{
  using f=fixture('oci');
  f.connect();
  f.connect('peer');
  ociReported(f,'one',ociPrevious,'10');
  ociReported(f,'one',ociDay,'13','2026-12-06T01:00:00.000Z');
  ociReported(f,'peer',ociDay,'77','2026-12-06T02:00:00.000Z');
  f.reading({id:'peer',date:ociDay,account:ociPayer,observedAt:'2026-12-06T02:00:00.000Z',
    key:'unrelated-source',currency:'EUR',amount:'999',source:'https://example.invalid/report'});
  const read=()=>loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  assert.equal((await read()).state,'unavailable');
  ociReported(f,'peer',ociDay,'1e2','2026-12-06T03:00:00.000Z',ociPayer,'EUR');
  assert.equal((await read()).state,'unavailable');

  ociReported(f,'peer',ociDay,'13','2026-12-06T04:00:00.000Z');
  assert.equal((await read()).comparisons[0]?.current,'13');
  ociReported(f,'peer',ociDay,'77','2026-12-06T05:00:00.000Z');
  ociReported(f,'peer',ociDay,'1e2','2026-12-06T05:00:00.000Z',ociPayer,'EUR');
  assert.equal((await read()).comparisons[0]?.current,'13');
  ociReported(f,'peer',ociDay,'5','2026-12-06T05:00:00.000Z',ociPayer,'EUR');
  assert.equal((await read()).state,'unavailable');
});

test('an OCI peer empty receipt after silent credential rotation cannot withdraw another connection',async()=>{
  using f=fixture('oci');
  f.connect();
  f.connect('peer');
  const dated='2026-12-06T00:00:00.000Z';
  ociReported(f,'one',ociPrevious,'10');
  ociReported(f,'one',ociDay,'13','2026-12-06T10:00:00.000Z');
  ociReported(f,'peer',ociDay,'13',dated);
  f.sql.exec("UPDATE connections SET generation=1 WHERE id='peer'");
  f.sql.prepare('INSERT INTO oci_cost_empty_receipts VALUES (?,?,?)').run('peer',ociDay,'2026-12-06T12:00:00.000Z');
  const report=await loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  assert.equal(report.state,'ready');
  assert.equal(report.comparisons[0]?.delta,'3');
});

test('OCI payer and connection seeks stay bounded even when unrelated tenancies have many daily revisions',async()=>{
  using f=fixture('oci');
  for (const id of ['one','same','unrelated']) f.connect(id);
  const cutoff='2026-12-06T00:00:00.000Z';
  ociReported(f,'one',ociDay,'13',cutoff);
  ociReported(f,'one',ociPrevious,'10','2026-12-05T00:00:00.000Z');
  ociReported(f,'same',ociDay,'13',cutoff);
  const revisions=(id:string,account:string,count:number)=>{
    for (let i=0;i<count;i++) f.reading({id,account,date:ociDay,amount:'55',key:String(i),
      observedAt:new Date(Date.parse(cutoff)+i+1).toISOString()});
  };
  revisions('unrelated',ociOtherPayer,513);
  const read=()=>loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  assert.equal((await read()).comparisons[0]?.delta,'3');
  assert.ok(f.plans.some(plan=>plan.includes('SEARCH m USING INDEX oci_cost_anomaly_scope_by_day (connection_id=? AND charge_period_start>?')));
  assert.ok(f.plans.some(plan=>plan.includes('SEARCH m USING INDEX oci_comparison_peer_by_payer_day (billing_account_key=? AND charge_period_start=?')));
  revisions('same',ociPayer,513);
  assert.equal((await read()).state,'too_many');
});

test('selected OCI requires 48 hours for each receipt and caps local revisions before ranking',async()=>{
  using f=fixture('oci');
  f.connect();
  const cutoff='2026-12-06T00:00:00.000Z';
  const read=()=>loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  ociReported(f,'one',ociPrevious,'0','2026-12-05T00:00:00.000Z');
  ociReported(f,'one',ociDay,'13','2026-12-05T23:59:59.999Z');
  assert.deepEqual((await read()).gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
  ociReported(f,'one',ociDay,'-0.000000000000000005',cutoff);
  assert.equal((await read()).comparisons[0]?.delta,'-0.000000000000000005');
  for (let i=0;i<511;i++) {
    f.reading({account:ociPayer,date:ociDay,amount:'13',key:'history-'+i,
      observedAt:new Date(Date.parse(cutoff)+i+1).toISOString()});
  }
  assert.equal((await read()).state,'too_many');
});

test('OCI project evidence overflow keeps exact account totals in the selected currency',async()=>{
  using f=fixture('oci');
  f.connect();
  ociReported(f,'one',ociPrevious,'10');
  ociReported(f,'one',ociDay,'13');
  f.sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM ids WHERE id<129)
    INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    SELECT 'one','project-' || id,'Project ' || id,1,'2026-12-03T00:00:00.000Z' FROM ids`);
  const result=await loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  assert.equal(result.state,'ready');
  assert.deepEqual(result.comparisons[0]?.projects,{items:[],residual:{current:'13',previous:'10',delta:'3'}});
  const focused=await loadFocusedCostChanges(f.db,{...ociOptions,connectionId:'one',currency:'USD',dimension:'projects'});
  assert.equal(focused.detailState,'too_many');
  assert.equal(focused.comparisons[0]?.delta,'3');
});

test('OCI keeps its account total when full project rows would exceed the response budget',async()=>{
  using f=fixture('oci');
  f.connect();
  ociReported(f,'one',ociPrevious,'10');
  ociReported(f,'one',ociDay,'13');
  const insert=f.sql.prepare(`INSERT INTO project_allocation_history
    (connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES ('one',?,?,1,?,?)`);
  for (let i=0;i<126;i++) {
    insert.run('previous-'+i,'履歴'.repeat(38),midnight(ociPrevious),midnight(ociDay));
    insert.run('current-'+i,'当月'.repeat(38),midnight(ociDay),null);
  }
  const result=await loadCostChanges(f.db,{...ociOptions,connectionId:'one'});
  assert.equal(result.state,'ready');
  assert.deepEqual(result.comparisons[0]?.projects,{items:[],residual:{current:'13',previous:'10',delta:'3'}});
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=64*1024);
});

test('OCI keeps the total when an account-only revision replaces detailed readings', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13'});
  f.detail('2026-12-02','oci.daily_service_cost','service/Compute','5');
  f.detail('2026-12-03','oci.daily_service_cost','service/Compute','7','2026-12-05T12:00:00.000Z');
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.comparisons[0]?.services,{items:[],residual:{current:'13',previous:'10',delta:'3'}});
});

test('OCI rejects a different tenancy and first-day comparison has no fictional history', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13',account:'another-tenancy'});
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ambiguous_scope');
  assert.deepEqual(report.comparisons,[]);
  assert.equal((await loadCostChanges(f.db,{provider:'anthropic',period:'monthToDate',now:new Date('2026-12-01')})).windows,null);
});

test('an unresolved same-revision tie or a withheld day stays visible as a coverage gap', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-02',key:'same-revision',amount:'100',completeness:'partial'});
  f.reading({date:'2026-12-03',amount:'12'});
  f.reading({date:'2026-12-03',key:'jpy',currency:'JPY',amount:'0',completeness:'partial'});
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'unavailable');
  assert.deepEqual(report.gaps,[
    {currency:'JPY',currentObservedDays:0,previousObservedDays:0},
    {currency:'USD',currentObservedDays:1,previousObservedDays:0}
  ]);
});

test('a newer OCI currency partition withholds earlier currencies removed from that day', async () => {
  using f = fixture('oci');
  f.connect();
  const earlier = '2026-12-06T12:00:00.000Z';
  f.reading({date:'2026-12-02',amount:'10',observedAt:earlier});
  f.reading({date:'2026-12-02',key:'old-jpy',currency:'JPY',amount:'120',observedAt:earlier});
  f.reading({date:'2026-12-02',key:'latest-usd',amount:'11',observedAt:'2026-12-06T13:00:00.000Z'});
  f.reading({date:'2026-12-03',amount:'13'});
  f.reading({date:'2026-12-03',key:'jpy-current',currency:'JPY',amount:'130'});
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.deepEqual(report.comparisons.map(({currency,delta}) => ({currency,delta})),[{currency:'USD',delta:'2'}]);
  assert.deepEqual(report.gaps,[{currency:'JPY',currentObservedDays:1,previousObservedDays:0}]);
});

test('large OCI detail falls back to the same exact account totals and residual', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13'});
  for (let i = 0; i < 40; i++) {
    const resource = 'resource/' + 'x'.repeat(950) + i;
    f.detail('2026-12-02','oci.daily_resource_cost',resource,'0');
    f.detail('2026-12-03','oci.daily_resource_cost',resource,'0');
  }
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ready');
  assert.equal(report.comparisons[0]?.delta,'3');
  assert.deepEqual(report.comparisons[0]?.resources,{items:[],residual:{current:'13',previous:'10',delta:'3'}});
});

test('a historical project rules cap withholds rather than truncates the allocation', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'12'});
  f.reading({date:'2026-12-05',amount:'15'});
  f.sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 129)
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from)
    SELECT 'one','project-' || id,'Project ' || id,1,'2026-01-01T00:00:00.000Z' FROM ids`);
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now});
  assert.equal(report.state,'too_many');
  assert.deepEqual(report.comparisons,[]);
  const evidence = await loadDailyCostEvidence(f.db,{
    provider:'anthropic',start:'2026-12-04',end:'2026-12-06',observedThrough:now.toISOString()
  });
  assert.equal(evidence.state,'ready');
  assert.deepEqual(evidence.rows.map(row => [row.amount,row.projects]),[['12',[]],['15',[]]]);
});

test('explicit daily evidence scope selects a single connection for the requested provider', async () => {
  using f = fixture('oci');
  f.connect();
  f.connect('two');
  f.reading({date:'2026-12-03',amount:'1'});
  f.reading({date:'2026-12-03',amount:'2',id:'two'});
  const options = {provider:'oci',start:'2026-12-03',end:'2026-12-04',observedThrough:now.toISOString()} as const;
  assert.equal((await loadDailyCostEvidence(f.db,options)).state,'ambiguous_scope');
  const scoped = await loadDailyCostEvidence(f.db,{...options,connectionId:'two'});
  assert.deepEqual(scoped.connection,{id:'two',label:'two'});
  assert.deepEqual(scoped.rows.map(row => row.amount),['2']);
  assert.equal((await loadDailyCostEvidence(f.db,{...options,connectionId:'two',provider:'anthropic'})).state,'no_connection');
});

test('dashboard project rows attribute the original UTC charge day once with its historical weight and native currency', async () => {
  using f = fixture('oci');
  f.connect();
  f.sql.exec(`INSERT INTO projects VALUES ('p','Build');
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES ('one','p','Original name',2500,'2026-11-01','2026-12-02T00:00:00.000Z'),
           ('one','p','Build',5000,'2026-12-02T00:00:00.000Z',NULL)`);
  f.reading({date:'2026-12-01',amount:'-0.000000000000000008',currency:'EUR'});
  f.reading({date:'2026-12-01',amount:'400',currency:'JPY',key:'yen'});
  f.detail('2026-12-01','oci.daily_cost','account','700');
  f.detail('2026-12-01','oci.daily_service_cost','service/Compute','700');
  f.detail('2026-12-01','oci.daily_resource_cost','resource/x','700');
  const params = new URLSearchParams('project=p&provider=oci&section=billing&from=2026-12-01&to=2026-12-01');
  const state = await loadDashboardFilterState(f.db,params);
  const load = (filters = state.filters) => loadDashboardProjectCosts(f.db,{...state,filters},params,'Asia/Tokyo',now);
  const report = await load();
  assert.deepEqual(report!.daily.map(({currency,amount,projectName,chargeStart,chargeEnd}) =>
    [currency,amount,projectName,chargeStart,chargeEnd]),[
    ['EUR','-0.000000000000000002','Original name',midnight('2026-12-01'),midnight('2026-12-02')],
    ['JPY','100','Original name',midnight('2026-12-01'),midnight('2026-12-02')]
  ]);
  assert.deepEqual(report!.snapshots,[]);
  const allMetrics = await loadDashboardProjectCosts(f.db,{...state,filters:{...state.filters,section:undefined}},params,'UTC',now);
  assert.equal(allMetrics!.daily.length,2);
  assert.deepEqual(allMetrics!.snapshots,[]);
  assert.deepEqual((await load({...state.filters,currency:'JPY'}))!.daily.map(row => row.amount),['100']);
  assert.deepEqual((await load({...state.filters,section:'usage'}))!.daily,[]);
  f.connect('second');
  assert.deepEqual((await load())!.warnings,[{provider:'oci',reason:'ambiguous_scope'}]);
  assert.equal((await load({...state.filters,connection:'one'}))!.daily.length,2);
});

test('dashboard project pages cross the ledger/snapshot boundary without dropping or repeating a share', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.sql.exec(`INSERT INTO projects VALUES ('p','Build');
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Build',2500,'2025-01-01');`);
  for (let i = 0; i < 49; i++) {
    const date = new Date(Date.parse('2026-10-01') + i * 86_400_000).toISOString().slice(0,10);
    f.reading({date,amount:'1'});
  }
  for (const resource of ['A','B','C']) f.detail('2026-10-06','historical-fee',resource,'10');
  const params = new URLSearchParams('from=2026-10-01&to=2026-11-30&connection=one&currency=usd&project=p');
  const state = await loadDashboardFilterState(f.db,params,{providerId:'anthropic'});
  const first = await loadDashboardProjectCosts(f.db,state,params,'UTC',now);
  assert.equal(first!.daily.length,49);
  assert.deepEqual(first!.snapshots.map(row => row.point.resourceId),['A']);
  assert.equal(first!.previous,null);
  const link = new URL(first!.next!,'https://example.test/dashboards/anthropic');
  assert.equal(link.pathname,'/dashboards/anthropic');
  assert.equal(link.searchParams.get('currency'),'USD');
  assert.equal(link.searchParams.get('connection'),'one');
  assert.equal(link.searchParams.get('project'),'p');
  const second = await loadDashboardProjectCosts(f.db,state,link.searchParams,'UTC',now);
  assert.deepEqual(second!.daily,[]);
  assert.deepEqual(second!.snapshots.map(row => [row.point.resourceId,row.amount]),[['B','2.5'],['C','2.5']]);
  assert.equal(second!.next,null);
  assert.equal(new URL(second!.previous!,link).searchParams.has('projectPage'),false);
  const before = f.queries.length;
  assert.equal(await loadDashboardProjectCosts(f.db,{...state,invalid:true},params,'UTC',now),null);
  const tooLong = await loadDashboardProjectCosts(f.db,{...state,filters:{...state.filters,from:'2020-01-01'}},params,'UTC',now);
  assert.equal(tooLong!.invalidRange,true);
  assert.equal(f.queries.length,before);
});
