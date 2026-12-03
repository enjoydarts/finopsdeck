import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {openaiOrganizationCostRef} from '../../../packages/providers/src/cost-mapping.ts';
import {budgetDailyLedgerAmount, usesBudgetDailyLedger} from '../src/lib/server/budget-daily-evidence.ts';
import {openRouterActivityMetric, openRouterActivitySourceRef, openRouterWithdrawal} from '../src/lib/server/openrouter-activity-evidence.ts';

const start = '2026-12-01T00:00:00.000Z';
const end = '2026-12-02T00:00:00.000Z';
const at = '2026-12-02T03:00:00.000Z';
const later = '2026-12-02T04:00:00.000Z';
const recovered = '2026-12-02T05:00:00.000Z';

function fixture(provider:'openai'|'openrouter') {
  const sql = new DatabaseSync(':memory:');
  const base = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(base).filter(file=>file.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,base),'utf8'));
  for (const id of ['one','two']) sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?,?,?,'connected',?,0)`).run(id,provider,id,at);
  const metric = provider==='openai' ? 'openai.daily_cost' : openRouterActivityMetric;
  const stableKey = JSON.stringify([metric,'account','USD',start,end]);
  function save(amount:string,observedAt:string,key=stableKey,currency='USD',id='one') {
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,source_type,source_ref,mapping_version,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'provider_api',?,?,?,?,?,?,?,'daily','account','complete',?)`).run(id,key,
      provider==='openai' ? openaiOrganizationCostRef : openRouterActivitySourceRef,provider==='openai' ? 'openai/1' : 'openrouter/2',
      currency,start,end,amount,metric,observedAt);
  }
  function statement(asOf?:string) {
    const expression = budgetDailyLedgerAmount({metricId:'m.metric_id',connectionId:'m.connection_id',currency:'m.billing_currency',
      start:'m.charge_period_start',end:'m.charge_period_end',...(asOf===undefined ? {} : {asOf:'m.observed_at'})});
    return `WITH input(metric_id,connection_id,billing_currency,charge_period_start,charge_period_end,observed_at) AS (VALUES (?,?,?,?,?,?))
      SELECT ${expression} AS amount FROM input AS m`;
  }
  function amount(currency='USD',asOf?:string) {
    return sql.prepare(statement(asOf)).get(metric,'one',currency,start,end,asOf??null)?.amount;
  }
  const queryPlan = () => sql.prepare('EXPLAIN QUERY PLAN '+statement(at)).all(metric,'one','USD',start,end,at).map(row=>row.detail).join('\n');
  return {sql,save,amount,queryPlan,[Symbol.dispose]:()=>sql.close()};
}

test('OpenAI budgets resolve latest currency, conflicts, and successful omissions before admitting an amount', () => {
  using f = fixture('openai');
  assert.equal(f.amount(),null);
  f.save('12',at,'first');
  f.save('-0.1000000000000000010',later,'correction','EUR');
  assert.equal(f.amount(),null);
  assert.equal(f.amount('EUR'),'-0.100000000000000001');
  assert.equal(f.amount('USD',at),'12');
  f.save('8',later,'tied');
  assert.equal(f.amount('EUR'),null);
  assert.equal(f.amount('USD'),null);
  f.save('-0.00',recovered,'measured');
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('two',start.slice(0,10),recovered);
  assert.equal(f.amount(),'0');
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('one',start.slice(0,10),recovered);
  assert.equal(f.amount(),null);
  assert.equal(f.amount('USD',at),'12');
  f.save('0','2026-12-02T06:00:00.000Z','next');
  assert.equal(f.amount(),'0');
  assert.match(f.queryPlan(),/SEARCH m USING INDEX cost_records_openai_charge_days \(connection_id=\? AND charge_period_start=\? AND observed_at>\? AND observed_at<\?\)/);
});

test('a later ineligible OpenAI receipt suppresses the previous eligible amount', () => {
  using f = fixture('openai');
  f.save('1',at,'first');
  f.save('2',later,'latest');
  assert.equal(f.amount(),'2');
  for (const change of ["source_ref='other'", "completeness='partial'", "mapping_version='other'",
    "billed_cost='2'", "effective_cost='2'", "focus_input_version='1.3'", "reported_cost='1e8'"]) {
    f.sql.exec(`SAVEPOINT receipt; UPDATE cost_records SET ${change} WHERE source_record_key='latest'`);
    assert.equal(f.amount(),null,change);
    f.sql.exec('ROLLBACK TO receipt; RELEASE receipt');
  }
});

test('OpenRouter budgets accept verified historical rows and require an active same-connection account day', () => {
  using f = fixture('openrouter');
  f.save('50',at,'wrong-key');
  assert.equal(f.amount(),null);
  f.save('-0.000000000000000001',at);
  assert.equal(f.amount(),'-0.000000000000000001');
  assert.equal(f.amount('EUR'),null);
  const marker = JSON.stringify([openRouterWithdrawal,start.slice(0,10)]);
  function withdraw(id:string) {
    f.save('0',later,marker,'USD',id);
    f.sql.prepare('UPDATE cost_records SET mapping_version=?,completeness=\'unknown\',reported_cost=NULL WHERE source_record_key=? AND connection_id=?')
      .run(openRouterWithdrawal,marker,id);
  }
  withdraw('two');
  assert.equal(f.amount(),'-0.000000000000000001');
  withdraw('one');
  assert.equal(f.amount(),null);
  assert.equal(f.amount('USD',at),'-0.000000000000000001');
  f.save('0',recovered);
  assert.equal(f.amount(),'0');
  assert.match(f.queryPlan(),/SEARCH m USING INDEX sqlite_autoindex_cost_records_1 \(connection_id=\? AND source_record_key=\?\)/);
});

test('only organization Costs and account Activity budget metrics use this ledger', () => {
  for (const metric of ['openai.daily_cost', openRouterActivityMetric]) assert.equal(usesBudgetDailyLedger(metric),true);
  for (const metric of ['openai.spend_limit','openrouter.credits_used','oci.daily_cost']) assert.equal(usesBudgetDailyLedger(metric),false);
});
