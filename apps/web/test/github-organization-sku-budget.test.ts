import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {DatabaseSync, type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {githubOrganizationSummaryUrl} from '../../../packages/providers/github/billing.ts';
import {collectGitHubBilling} from '../../../packages/providers/github/collection.ts';
import {findProvider} from '../../../packages/providers/src/index.ts';
import {accountKey} from '../../../packages/providers/src/cost-mapping.ts';
import {loadDashboardBudget} from '../src/lib/server/dashboard-budget.ts';

const accountMetric = 'github.daily_metered_cost', skuMetric = 'github.daily_net_cost';
const old = 'organization/example', canonical = 'organization-id/42';
const suffix = '/Actions/Linux/minutes';
const payer = await accountKey('github','42');
const first = '2026-12-01T00:00:00.000Z', second = '2026-12-02T00:00:00.000Z', third = '2026-12-03T00:00:00.000Z';
const oldAt = '2026-12-02T01:00:00.000Z', at = '2026-12-03T01:00:00.000Z', now = new Date('2026-12-03T01:01:00.000Z');

test('verified organization SKU observations use the summary receipt time even on a historical read',async () => {
  const rows = [{product:'Actions',sku:'Linux',unitType:'minutes',netAmount:4,grossQuantity:1}];
  const report = (usageItems:unknown[]) => Response.json({organization:'Example',timePeriod:{year:2026,month:12,day:1},usageItems});
  const page = await collectGitHubBilling(findProvider('github')!,{apiKey:'fixture',organization:'example'},oldAt,
    async url => String(url).includes('/usage/summary') ? report(rows) : report([{unitType:'credits',netAmount:1}]),
    'usage',()=>at,'42');
  assert.deepEqual(page.observations.filter(p=>p.resourceId===canonical+suffix).map(p=>p.observedAt),[at,at]);
  assert.equal(page.observations.find(p=>p.metricId==='github.daily_ai_credit_cost')?.observedAt,oldAt);
});

function fixture(resource:string) {
  const sql = new DatabaseSync(':memory:');
  sql.limits.exprDepth = 100;
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  const db = {prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({all:()=>({results:sql.prepare(query).all(...args)})})})} as unknown as D1Database;
  for (const id of ['app','peer']) sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at)
    VALUES (?,'github',?,'connected',?,0,?)`).run(id,id,first,at);
  function summary(id:string,account:string,start:string,end:string,receipt:string,key:string|null=payer) {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,'10',?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([accountMetric,account,'USD',start,end]),githubOrganizationSummaryUrl,key,start,end,accountMetric,receipt);
  }
  function observation(id:string,account:string,start:string,end:string,receipt:string,value:string) {
    sql.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
      completeness,observed_at,period_start,period_end) VALUES (?,?,?,'cost',?,'money','USD','api','actual','resource','complete',?,?,?)`)
      .run(id,account+suffix,skuMetric,value,receipt,start,end);
  }
  sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
    completeness,observed_at,period_start,period_end) VALUES ('app',?,?,'cost','4','money','USD','api','actual','resource','complete',?,?,?)`)
    .run(resource+suffix,skuMetric,at,second,third);
  sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('app',?,?,'USD','resource','daily','9',0,'revision')`).run(resource+suffix,skuMetric);
  sql.prepare(`INSERT INTO budget_observations VALUES ('app',?,?,'USD',0,'resource','daily',?,
    '2027-01-01T00:00:00.000Z','99',?,'4',?,?,NULL)`).run(resource+suffix,skuMetric,first,at,second,third);
  const read = async () => (await loadDashboardBudget(db,{now})).rows[0]?.amount;
  return {sql,summary,observation,read,[Symbol.dispose]:()=>sql.close()};
}

for (const resource of [canonical,old]) test('dashboard SKU budget follows selected payer and exact receipts for '+resource,async () => {
  using f = fixture(resource);
  f.summary('app',resource,second,third,at);
  f.observation('app',resource,second,third,at,'4');
  f.summary('app',old,first,second,oldAt);
  f.observation('app',old,first,second,oldAt,'-1.00000000000000001');
  assert.equal(await f.read(),'2.99999999999999999');
  f.sql.prepare('UPDATE observations SET completeness=\'partial\' WHERE observed_at=?').run(oldAt);
  assert.equal(await f.read(),null);
  f.sql.prepare('UPDATE observations SET completeness=\'complete\',observed_at=? WHERE observed_at=?').run(second,oldAt);
  f.observation('peer',old,first,second,oldAt,'55');
  f.observation('app','organization/another',first,second,oldAt,'66');
  assert.equal(await f.read(),null);
  f.observation('app',old,first,second,oldAt,'0');
  assert.equal(await f.read(),'4');
  f.sql.prepare(`INSERT INTO observations SELECT connection_id,resource_id,metric_id,kind,'8',unit,currency,source,quality,coverage,
    completeness,observed_at,period_start,period_end,provider_updated_at,reset_at,'2026-12-01' FROM observations
    WHERE connection_id='app' AND resource_id=? AND observed_at=?`).run(old+suffix,oldAt);
  assert.equal(await f.read(),null);
  f.sql.exec('DELETE FROM observations WHERE reported_date IS NOT NULL');
  f.summary('peer',canonical,first,second,'2026-12-03T00:30:00.000Z');
  assert.equal(await f.read(),null);
});

test('an organization token SKU keeps its measured budget while a numeric SKU without payer proof waits',async () => {
  using token = fixture(old);
  token.summary('app',old,second,third,at,null);
  assert.equal(await token.read(),'99');
  using app = fixture(canonical);
  assert.equal(await app.read(),null);
});
