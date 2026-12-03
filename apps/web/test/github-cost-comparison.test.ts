import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { githubPersonalCostConnections, loadGitHubPersonalCostEvidence } from '../src/lib/server/github-cost-comparison.ts';

const range = {start:'2026-11-01',end:'2026-12-01',observedThrough:'2026-12-02T12:00:00.000Z'};
const metric = 'github.daily_metered_cost', absence = 'github/personal-absence';
const amountAt = '2026-11-12T00:00:00.000Z', changedAt = '2026-11-13T00:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const queries:string[] = [];
  let plan:string[] = [];
  const db = {prepare(query:string) {
    queries.push(query);
    return {bind:(...args:SQLInputValue[]) => ({all:() => {
      plan = sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail));
      return {results:sql.prepare(query).all(...args)};
    }})};
  }} as unknown as D1Database;
  const connect = (id:string) => sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'github',?,'connected','2026-01-01',0)`).run(id,id);
  function receipt(id:string, amount:string|null, {date='2026-11-10',observedAt=amountAt,payer='f'.repeat(64),
    key,source=githubPersonalSummaryUrl}: {date?:string;observedAt?:string;payer?:string;key?:string;source?:string} = {}) {
    const start = date+'T00:00:00.000Z', end = new Date(Date.parse(start)+86400000).toISOString();
    const resource = 'user/123';
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,?,'daily','account',?,?)`)
      .run(id,key ?? JSON.stringify(amount===null ? [absence,payer,start] : [metric,resource,'USD',start,end]),
        amount===null ? absence : 'github/1',source,payer,start,end,amount,amount===null ? resource : null,metric,
        amount===null ? 'unknown' : 'complete',observedAt);
  }
  return {sql,db,queries,get plan() {return plan;},connect,receipt,[Symbol.dispose]:() => sql.close()};
}

test('GitHub selects proven personal scope and compares only complete closed personal USD days', async () => {
  using f = fixture();
  f.connect('org'); f.connect('personal'); f.connect('unverified');
  f.receipt('org','45',{source:'https://example.org/organization'});
  f.receipt('unverified','60',{payer:'invalid'});
  f.receipt('personal','0'); f.receipt('personal','-0.0000000000000001',{date:'2026-11-11'});
  f.receipt('personal','99',{date:'2026-11-12'}); // Received before the day closed.
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('personal','p','Build',10000,'2026-11-11T00:00:00.000Z')`);
  const report = await loadGitHubPersonalCostEvidence(f.db,{...range,includeProjects:true});
  assert.equal(f.queries.length,1);
  const plan = f.plan.join('\n');
  assert.match(plan,/cost_records_github_personal_charge_days \(connection_id=\? AND charge_period_start>\? AND charge_period_start<\?/);
  assert.match(plan,/cost_records_github_personal_charge_payer \(billing_account_key=\? AND charge_period_start=\? AND observed_at>\? AND observed_at<\?/);
  assert.match(plan,/cost_records_github_personal_absence_payer \(billing_account_key=\? AND charge_period_start=\?/);
  assert.match(plan,/sqlite_autoindex_cost_records_1 \(connection_id=\? AND source_record_key>\? AND source_record_key<\?/);
  assert.deepEqual(report.connection,{id:'personal',label:'personal'});
  assert.deepEqual(report.rows.map(r => [r.date,r.amount,r.projects.map(p => p.projectId)]),
    [['2026-11-10','0',[]],['2026-11-11','-0.0000000000000001',['p']]]);
  assert.deepEqual((await githubPersonalCostConnections(f.db,range.observedThrough)).map(c => c.id),['personal']);
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'org'})).state,'no_connection');
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'missing'})).state,'no_connection');
  const skip = await loadGitHubPersonalCostEvidence(f.db,{...range,exclude:{start:'2026-11-10',end:'2026-11-11'}});
  assert.deepEqual(skip.rows.map(r => r.date),['2026-11-11']);
});

test('GitHub keeps selected credentials independent across absence, zero, and conflicting sibling receipts', async () => {
  using f = fixture();
  f.connect('one'); f.connect('two'); f.receipt('one','7'); f.receipt('two',null,{observedAt:amountAt});
  const selected = () => loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'one'});
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,range)).state,'ambiguous_scope');
  assert.deepEqual((await selected()).rows,[]);
  f.sql.prepare('UPDATE cost_records SET reported_cost=?,observed_at=? WHERE connection_id=?').run('0',changedAt,'one');
  assert.deepEqual((await selected()).rows.map(r=>r.amount),['0']);
  f.receipt('two','4',{observedAt:'2026-11-14T00:00:00.000Z'});
  assert.deepEqual((await selected()).rows,[]);
  assert.deepEqual((await loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'one',observedThrough:changedAt})).rows.map(r=>r.amount),['0']);
  f.receipt('two','1',{date:'2026-11-11'});
  assert.deepEqual((await selected()).rows,[]);
});

test('GitHub withholds tied daily evidence and rejects multiple payer identities and over-limit inputs', async () => {
  using f = fixture();
  f.connect('one'); f.receipt('one','0'); f.receipt('one','1',{key:'other-receipt'});
  assert.deepEqual((await loadGitHubPersonalCostEvidence(f.db,range)).rows,[]);
  f.receipt('one','3',{payer:'a'.repeat(64),date:'2026-11-11'});
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,range)).state,'ambiguous_scope');
  f.sql.exec("DELETE FROM cost_records WHERE reported_cost='3'");
  for (let i=0;i<511;i++) f.receipt('one','1',{key:'overflow-'+i});
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,range)).state,'too_many');
});

test('GitHub ignores organization, AI, and unsupported or malformed receipt rows on a proven personal connection', async () => {
  using f = fixture();
  f.connect('one'); f.receipt('one','5');
  const bad = [
    "metric_id='github.daily_ai_credit_cost'","source_ref='https://example.org/organization'",
    "mapping_version='github/legacy'","billing_currency='EUR'","resource_id='product/actions'",
    "completeness='partial'","billing_account_key='invalid'","billed_cost='8'",
    "charge_period_end='2026-11-12T08:00:00.000Z'","observed_at='2026-11-19T00:00:00.001Zextra'"
  ];
  for (const [i,change] of bad.entries()) {
    const key = 'bad-'+i;
    f.receipt('one','1000',{key,date:'2026-11-11'});
    f.sql.prepare('UPDATE cost_records SET '+change+' WHERE source_record_key=?').run(key);
  }
  const report = await loadGitHubPersonalCostEvidence(f.db,range);
  assert.deepEqual(report.rows.map(r=>[r.date,r.amount]),[['2026-11-10','5']]);
});

test('GitHub bounds project allocations, account selectors and automatic connection discovery', async () => {
  using f = fixture();
  f.connect('one'); f.receipt('one','5');
  const rule = f.sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one',?,?,1,'2026-01-01')`);
  for (let i=0;i<129;i++) rule.run('project-'+i,'Project '+i);
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,{...range,includeProjects:true})).state,'too_many');
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,range)).state,'ready');
  for (let i=0;i<200;i++) f.connect('other-'+i);
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,range)).state,'too_many');
  assert.deepEqual(await githubPersonalCostConnections(f.db),[]);
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'one'})).state,'ready');
});

test('GitHub withholds a newer damaged amount without reviving an earlier valid charge', async () => {
  using f = fixture();
  f.connect('one'); f.receipt('one','9');
  f.receipt('one','1',{key:'newer',observedAt:changedAt});
  for (const amount of ['garbage','0\n','1e2','01','-0','1.00','9'.repeat(229)]) {
    f.sql.prepare("UPDATE cost_records SET reported_cost=? WHERE source_record_key='newer'").run(amount);
    const report = await loadGitHubPersonalCostEvidence(f.db,range);
    assert.deepEqual(report.rows,[],JSON.stringify(amount));
    assert.deepEqual(report.currencies,['USD']);
  }
});
