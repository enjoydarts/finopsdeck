import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { accountKey, mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { loadConnectionCostRecords, loadMonthlyCosts, monthlyCostQuery } from '../src/lib/server/cost-records.ts';
import { preserveBillingDayMarkers } from '../src/lib/server/billing-day-markers.ts';
import { loadDashboardBudget } from '../src/lib/server/dashboard-budget.ts';
import { saveBudgetRule, thresholdAlertWrites } from '../src/lib/server/alert-thresholds.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { queryProjectCosts } from '../src/lib/server/project-history.ts';
import { loadProviderSpend } from '../src/lib/server/provider-spend.ts';

const metric = 'github.daily_metered_cost';
const orgRef = 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization';
const personalRef = 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-a-user';
const absenceVersion = 'github/organization-absence';
const old = 'organization/old-org', canonical = 'organization-id/101';
const payer = await accountKey('github','101'), personalPayer = await accountKey('github','user/101');
const start = '2026-11-01T00:00:00.000Z', end = '2026-11-02T00:00:00.000Z';
const at = (hour:number) => '2026-11-02T'+String(hour).padStart(2,'0')+':00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.limits.exprDepth = 100;
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),
      all:()=>({results:statement.all(...args)}),first:()=>statement.get(...args) ?? null,
      run:()=>({meta:{changes:Number(statement.run(...args).changes)}})};
  }
  const db = {prepare,batch:(parts:ReturnType<typeof prepare>[])=>parts.map(part=>part.all())} as unknown as D1Database;
  function connection(id:string) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'github',?,'connected',?,0)`).run(id,id,start);
    sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
      VALUES (?,'p','Build',10000,?)`).run(id,start);
  }
  function amount(id:string,resource:string,value:string,observedAt:string,billingAccountKey:string|null = payer,source = orgRef,
    period = {start,end}) {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,?,?,'daily','account','complete',?)
      ON CONFLICT(connection_id,source_record_key) DO UPDATE SET reported_cost=excluded.reported_cost,observed_at=excluded.observed_at`)
      .run(id,JSON.stringify([metric,resource,'USD',period.start,period.end]),source,billingAccountKey,period.start,period.end,value,metric,observedAt);
    for (const table of ['observations','metric_current']) sql.prepare(`INSERT INTO ${table}
      (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,period_start,period_end)
      VALUES (?,?,?,'cost',?,'money','USD','api','actual','account','complete',?,?,?)
      ${table==='metric_current' ? 'ON CONFLICT DO UPDATE SET observed_at=excluded.observed_at,value=excluded.value' : ''}`)
      .run(id,resource,metric,value,observedAt,period.start,period.end);
  }
  function missing(id:string,observedAt:string) {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account','partial',?)`)
      .run(id,JSON.stringify([absenceVersion,payer,start]),absenceVersion,orgRef,payer,start,end,canonical,metric,observedAt);
  }
  return {sql,db,connection,amount,missing,[Symbol.dispose]:()=>sql.close()};
}

test('GitHub organization corrections withhold legacy aliases in Costs, metric history, projects and dashboard spending',async () => {
  using f = fixture();
  for (const id of ['app','peer','personal','pat']) f.connection(id);
  f.amount('app',old,'9.00000000000000001',at(1));
  f.amount('app',canonical,'9.00000000000000001',at(1));
  f.amount('personal','user/101','3',at(1),personalPayer,personalRef);
  f.amount('pat',old,'7',at(1),null);
  assert.deepEqual((await loadConnectionCostRecords(f.db,'app')).map(x=>x.reportedCost),['9.00000000000000001']);
  const report = await loadMonthlyCosts(f.db,{now:new Date(at(2))});
  assert.deepEqual(report.collected.totals,[{currency:'USD',amount:'12.00000000000000001'}]);

  f.missing('peer',at(3));
  assert.deepEqual(await loadConnectionCostRecords(f.db,'app'),[]);
  assert.deepEqual((await queryMetrics(f.db,{connectionId:'app',history:true,limit:12})).map(x=>x.value),[]);
  assert.equal((await queryMetrics(f.db,{connectionId:'app',history:true,limit:12,includeSupersededEvidence:true})).length,2);
  assert.deepEqual((await queryMetrics(f.db,{connectionId:'pat',history:true,limit:12})).map(x=>x.value),['7']);
  const before = await monthlyCostQuery(f.db,start,at(2),'reportedCost',{providerId:'github',connectionIds:['app']});
  assert.deepEqual(before.results.map(row=>row.reportedCost),['9.00000000000000001']);
  const project = () => queryProjectCosts(f.db,'p',{from:start,to:end},{offset:0,limit:20});
  assert.deepEqual((await project()).map(x=>[x.point.connectionId,x.amount]).sort(),[['pat','7'],['personal','3']]);
  const spend = await loadProviderSpend(f.db,'github',['app'],{now:new Date(at(4))});
  assert.deepEqual(spend.reportedTotals,[]);
  assert.deepEqual(spend.reported,[]);
  f.amount('app',canonical,'0',at(4));
  assert.deepEqual((await loadConnectionCostRecords(f.db,'app')).map(x=>x.reportedCost),['0']);
  assert.deepEqual((await project()).map(x=>[x.point.connectionId,x.amount]).sort(),[['app','0'],['pat','7'],['personal','3']]);
});

test('verified organization rules can be created and edited within D1 expression depth',async () => {
  using f = fixture();
  f.connection('app');
  f.amount('app',canonical,'4',at(1));
  const target = {connectionId:'app',resourceId:canonical,metricId:metric,currency:'USD'};
  assert.equal(await saveBudgetRule(f.db,target,'','10',true),'saved');
  const revision = String(f.sql.prepare('SELECT revision FROM budget_rules').get()?.revision);
  assert.equal(await saveBudgetRule(f.db,target,revision,'20',false),'saved');
});

test('disconnect transfers organization absence to a same-payer sibling with only a legacy alias',async () => {
  using f = fixture();
  f.connection('app'); f.connection('peer'); f.connection('pat');
  f.amount('app',old,'7',at(1));
  f.amount('pat',old,'7',at(1),null);
  f.missing('peer',at(2));
  // The application's disconnect batch applies the marker transfer before deleting credentials.
  await preserveBillingDayMarkers(f.db,'peer').run();
  f.sql.exec("DELETE FROM connections WHERE id='peer'");
  assert.deepEqual(await loadConnectionCostRecords(f.db,'app'),[]);
  assert.deepEqual((await loadConnectionCostRecords(f.db,'pat')).map(x=>x.reportedCost),['7']);
  assert.equal(f.sql.prepare("SELECT connection_id AS id FROM cost_records WHERE mapping_version='github/organization-absence'").get()?.id,'app');
});

test('disconnect preserves a payer withdrawal before an older receipt for that day reaches its sibling',async () => {
  using f = fixture();
  f.connection('app'); f.connection('peer');
  f.amount('app',old,'7',at(1),payer,orgRef,{start:'2026-10-31T00:00:00.000Z',end:start});
  f.missing('peer',at(2));
  await preserveBillingDayMarkers(f.db,'peer').run();
  f.sql.exec("DELETE FROM connections WHERE id='peer'");
  f.amount('app',canonical,'9',at(1));
  const active = await loadConnectionCostRecords(f.db,'app');
  assert.deepEqual(active.map(row=>row.chargePeriodStart),['2026-10-31T00:00:00.000Z']);
});

test('verified organization renames carry their saved budget rule and keep the monthly alert identity',async () => {
  const {githubOrganizationBudgetRuleWrites,githubOrganizationBudgetScope} = await import('../src/lib/server/github-organization-budget.ts');
  using f = fixture();
  f.connection('app');
  f.amount('app',old,'7',at(1));
  f.amount('app','organization/unverified','8',at(1),null);
  f.sql.exec("UPDATE connections SET lease_token='verified' WHERE id='app'");
  const rule = f.sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('app',?,?,'USD','account','daily','6',1,'revision')`);
  rule.run(old,metric);
  rule.run('organization/unverified',metric);
  f.sql.prepare(`INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,amount,
    limit_value,threshold,period_start,period_end,created_at)
    VALUES ('open','app','budget_threshold',?,?,'USD','money','7','6','6',?,'2026-12-01T00:00:00.000Z',?)`)
    .run(old,metric,start,at(1));
  const page = {observations:[],sources:[{id:'usage_summary',status:'no_data' as const}],completedDailyCostWindow:{
    start:'2026-11-01',end:'2026-11-02',
    accountReceipt:{billingAccountId:canonical,observedAt:at(2),completeness:'unknown' as const}}};
  const job = {connectionId:'app',generation:0,leaseToken:'verified',observedAt:at(2)};
  const scope = await githubOrganizationBudgetScope(page);
  for (const statement of githubOrganizationBudgetRuleWrites(f.db,{...job,leaseToken:'expired'},scope)) await statement.run();
  assert.equal(f.sql.prepare('SELECT resource_id AS id FROM threshold_alerts').get()?.id,old);
  for (const statement of githubOrganizationBudgetRuleWrites(f.db,job,scope)) await statement.run();
  assert.deepEqual(f.sql.prepare(`SELECT resource_id AS id,threshold,notify FROM budget_rules ORDER BY resource_id`)
    .all().map(Object.values),[[canonical,'6',1],['organization/unverified','6',1]]);
  assert.deepEqual(Object.values(f.sql.prepare('SELECT resource_id AS id,resolved_at FROM threshold_alerts').get()!),
    [canonical,null]);
});

test('GitHub organization budget amounts use eligible ledger days, even for a saved legacy rule',async () => {
  using f = fixture();
  f.connection('app'); f.connection('peer');
  f.amount('app',old,'7',at(1));
  f.sql.prepare('UPDATE connections SET last_collected_at=? WHERE id=\'app\'').run(at(1));
  f.sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('app',?,?,'USD','account','daily','9',0,'rule')`).run(old,metric);
  f.sql.prepare(`INSERT INTO budget_observations VALUES ('app',?,?,'USD',0,'account','daily',?,
    '2026-12-01T00:00:00.000Z','7',?,'7',?,?,NULL)`).run(old,metric,start,at(1),start,end);
  const budget = async (observed:string) => (await loadDashboardBudget(f.db,{now:new Date(observed)})).rows[0];
  assert.equal((await budget('2026-11-02T01:05:00.000Z'))?.amount,'7');
  f.missing('peer','2026-11-02T01:10:00.000Z');
  assert.equal((await budget('2026-11-02T01:11:00.000Z'))?.amount,null);
});

test('GitHub organization budget alert writes recheck a late peer withdrawal and recover with a newer receipt',async () => {
  using f = fixture();
  f.connection('app'); f.connection('peer');
  f.sql.exec("UPDATE connections SET lease_token='verified' WHERE id='app'");
  f.sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('app',?,?,'USD','account','daily','6',0,'rule')`).run(canonical,metric);
  async function ready(observedAt:string) {
    const point:ProviderObservation = {resourceId:canonical,metricId:metric,kind:'cost',value:'7',unit:'money',currency:'USD',
      source:'api',quality:'actual',coverage:'account',completeness:'complete',observedAt,periodStart:start,periodEnd:end,
      costEvidence:{billingAccountId:'101'}};
    f.amount('app',canonical,point.value,observedAt);
    const records = await mapCostRecords('github','app',[point]);
    assert.equal(records.length,1);
    return thresholdAlertWrites(f.db,{connectionId:'app',generation:0,leaseToken:'verified',observedAt},'github',[point],records);
  }
  const initial = await ready(at(1));
  assert.ok(initial.length);
  f.missing('peer',at(1));
  for (const row of initial) await row.run();
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM threshold_alerts WHERE kind='budget_threshold'").get()?.n,0);
  for (const row of await ready(at(2))) await row.run();
  assert.equal(f.sql.prepare("SELECT amount FROM threshold_alerts WHERE kind='budget_threshold'").get()?.amount,'7');
});

test('the first verified canonical collection evaluates a saved legacy budget rule in the same batch',async () => {
  using f = fixture();
  f.connection('app');
  f.amount('app',old,'4',at(1));
  f.sql.exec("UPDATE connections SET lease_token='verified' WHERE id='app'");
  f.sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('app',?,?,'USD','account','daily','6',0,'rule')`).run(old,metric);
  const observedAt = at(2);
  const point:ProviderObservation = {resourceId:canonical,metricId:metric,kind:'cost',value:'7',unit:'money',currency:'USD',
    source:'api',quality:'actual',coverage:'account',completeness:'complete',observedAt,periodStart:start,periodEnd:end,
    costEvidence:{billingAccountId:'101'}};
  const records = await mapCostRecords('github','app',[point]);
  const job = {connectionId:'app',generation:0,leaseToken:'verified',observedAt};
  const scope = {resource:canonical,payer};
  const writeAlerts = await thresholdAlertWrites(f.db,job,'github',[point],records,scope);
  assert.ok(writeAlerts.length,'the legacy rule supplies a candidate before the canonical rule is stored');
  const {githubOrganizationBudgetRuleWrites} = await import('../src/lib/server/github-organization-budget.ts');
  f.amount('app',canonical,point.value,observedAt);
  for (const row of [...githubOrganizationBudgetRuleWrites(f.db,job,scope),...writeAlerts]) await row.run();
  assert.deepEqual(Object.values(f.sql.prepare('SELECT resource_id,amount FROM threshold_alerts').get()!),[canonical,'7']);
});

test('a renamed SKU budget counts the matched earlier day on the first canonical collection',async () => {
  using f = fixture();
  f.connection('app');
  f.sql.exec("UPDATE connections SET lease_token='verified' WHERE id='app'");
  const sku = 'github.daily_net_cost';
  const suffix = '/Actions/linux/minutes';
  const secondDayEnd = '2026-11-03T00:00:00.000Z';
  const observedAt = '2026-11-03T01:00:00.000Z';
  f.amount('app',old,'9',at(1));
  f.amount('app',canonical,'10',observedAt,payer,orgRef,{start:end,end:secondDayEnd});
  f.sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('app',?,?,'USD','resource','daily','6',0,'rule')`).run(old+suffix,sku);
  const insert = (table:'observations'|'metric_current') => f.sql.prepare(`INSERT INTO ${table}
    (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('app',?,?,'cost',?,'money','USD','api','actual','resource','complete',?,?,?)`);
  const history = insert('observations');
  history.run(old+suffix,sku,'2',at(1),start,end);
  history.run(canonical+suffix,sku,'4',observedAt,end,secondDayEnd);
  insert('metric_current').run(canonical+suffix,sku,'4',observedAt,end,secondDayEnd);
  const point:ProviderObservation = {resourceId:canonical+suffix,metricId:sku,kind:'cost',value:'4',unit:'money',currency:'USD',
    source:'api',quality:'actual',coverage:'resource',completeness:'complete',observedAt,periodStart:end,periodEnd:secondDayEnd};
  const job = {connectionId:'app',generation:0,leaseToken:'verified',observedAt};
  const scope = {resource:canonical,payer};
  const writes = await thresholdAlertWrites(f.db,job,'github',[point],[],scope);
  const {githubOrganizationBudgetRuleWrites} = await import('../src/lib/server/github-organization-budget.ts');
  for (const row of [...githubOrganizationBudgetRuleWrites(f.db,job,scope),...writes]) await row.run();
  assert.deepEqual(Object.values(f.sql.prepare('SELECT resource_id,amount FROM threshold_alerts').get()!),[canonical+suffix,'6']);
});
