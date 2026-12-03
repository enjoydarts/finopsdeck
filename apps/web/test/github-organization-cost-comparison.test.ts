import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { githubOrganizationAccountEvidence, loadGitHubOrganizationCostEvidence } from '../src/lib/server/github-organization-cost-comparison.ts';

const options = {connectionId:'app',start:'2026-11-01',end:'2026-12-01',observedThrough:'2026-12-02T00:00:00.000Z'};
const receiptAt = '2026-12-01T00:00:00.000Z';
const metric = 'github.daily_metered_cost', absence = 'github/organization-absence';
const payer = await accountKey('github','123');
const otherPayer = await accountKey('github','456');

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.limits.exprDepth = 100;
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.limits.sqlLength=100_000;
  const plans:string[] = [];
  const db = {prepare(query:string) {
    return {bind:(...args:SQLInputValue[]) => ({all:() => {
      plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row => String(row.detail)));
      return {results:sql.prepare(query).all(...args)};
    }})};
  }} as unknown as D1Database;
  for (const id of ['app','peer','pat','person','absent','future']) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'github',?,'connected','2026-01-01',0)`).run(id,id);
  }
  function receipt(date:string,amount:string|null,{id='app',resource='organization-id/123',account=payer,
    at=receiptAt,source=githubOrganizationSummaryUrl,conflict=false}:{
    id?:string;resource?:string;account?:string|null;at?:string;source?:string;conflict?:boolean}={}) {
    const start=date+'T00:00:00.000Z',end=new Date(Date.parse(start)+86400000).toISOString();
    const key=amount===null ? [absence,account,start] : [metric,resource,'USD',start,end];
    if (conflict) key.push('github/organization-conflict');
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,resource_id,
      metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,?,'daily','account',?,?)`)
      .run(id,JSON.stringify(key),amount===null ? absence : 'github/1',source,account,start,end,amount,
        amount===null ? resource : null,metric,amount===null ? 'unknown' : 'complete',at);
    return JSON.stringify(key);
  }
  const read = (extra:Partial<Parameters<typeof loadGitHubOrganizationCostEvidence>[1]>={}) =>
    loadGitHubOrganizationCostEvidence(db,{...options,...extra});
  return {sql,plans,read,receipt,[Symbol.dispose]:() => sql.close()};
}

test('organization selection recognizes prior App money and absences outside the requested days',async () => {
  using f=fixture();
  f.receipt('2026-10-10','2',{resource:'organization/renamed'});
  f.receipt('2026-10-10',null,{id:'absent'});
  f.receipt('2026-10-10','1',{id:'pat',resource:'organization/renamed',account:null});
  f.receipt('2026-10-10','1',{id:'person',resource:'user/123',source:githubPersonalSummaryUrl});
  f.receipt('2026-10-10',null,{id:'future',at:'2026-12-03T00:00:00.000Z'});
  const selected = f.sql.prepare('SELECT c.id FROM connections c WHERE '+githubOrganizationAccountEvidence('c','?1')+' ORDER BY c.id')
    .all(options.observedThrough).map(row=>row.id);
  assert.deepEqual(selected,['absent','app']);
  for (const id of selected) {
    const report=await f.read({connectionId:String(id)});
    assert.equal(report.state,'ready');
    assert.deepEqual(report.currencies,['USD']);
    assert.deepEqual(report.rows,[]);
  }
  for (const connectionId of ['pat','person','future','unknown']) assert.equal((await f.read({connectionId})).state,'no_connection');
});

test('organization comparison preserves exact local money and projects at the last millisecond of each day',async () => {
  using f=fixture();
  const exact='-9007199254740993.00000000000000001';
  f.receipt('2026-11-10',exact,{resource:'organization/old-login'});
  const canonical=f.receipt('2026-11-10',exact);
  f.receipt('2026-11-19','0',{resource:'organization/new-login'});
  f.receipt('2026-11-14','8',{account:otherPayer,resource:'organization-id/456'});
  f.receipt('2026-11-11','5',{id:'peer'});
  f.receipt('2026-11-21','6',{at:'2026-11-21T06:30:00.000Z'});
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('app','before','Before',3000,'2026-11-10T23:59:59.999Z'),('app','after','After',7000,'2026-11-11T00:00:00.000Z'),
      ('peer','sibling','Other credential',10000,'2026-11-01T00:00:00.000Z')`);
  const report=await f.read({exclude:{start:'2026-11-12',end:'2026-11-18'},includeProjects:true});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.currencies,['USD']);
  assert.deepEqual(report.rows.map(r=>[r.date,r.amount,r.projects.map(p=>p.projectId)]),
    [['2026-11-10',exact,['before']],['2026-11-19','0',['after','before']]]);
  assert.equal(report.rows[0]?.sourceRecordKey,canonical);
  const rangeSeeks=f.plans.filter(p=>/connection_id=\? AND charge_period_start>\? AND charge_period_start<\?/.test(p));
  assert.equal(rangeSeeks.length,2,JSON.stringify(f.plans));
  assert.ok(f.plans.some(p=>/cost_records_github_organization_payer_day \(billing_account_key=\? AND charge_period_start=\? AND observed_at>\? AND observed_at<\?/.test(p)));
});

test('organization corrections and absences withhold local days through the report cutoff',async () => {
  using f=fixture();
  const newer='2026-12-01T01:00:00.000Z';
  f.receipt('2026-11-08','8',{resource:'organization/old'});
  f.receipt('2026-11-09','9');
  f.receipt('2026-11-10','10');
  f.receipt('2026-11-11','11');
  f.receipt('2026-11-12','12');
  f.receipt('2026-11-08','8',{id:'peer',at:newer});
  f.receipt('2026-11-09','9.00000000000000001',{id:'peer',at:newer});
  f.receipt('2026-11-10',null,{id:'peer',at:newer});
  f.receipt('2026-11-11',null,{conflict:true,at:newer});
  f.receipt('2026-11-12','12',{id:'peer'});
  assert.deepEqual((await f.read({observedThrough:receiptAt})).rows.map(r=>r.amount),['8','9','10','11','12']);
  assert.deepEqual((await f.read()).rows.map(r=>r.amount),['12']);
  f.receipt('2026-11-08','0',{at:'2026-12-01T02:00:00.000Z'});
  assert.deepEqual((await f.read()).rows.map(r=>r.amount),['0','12']);
});

test('mixed payer and mismatched numeric organization IDs are ambiguous including absence-only days',async () => {
  for (const amount of ['2',null]) for (const account of [payer,otherPayer]) {
    using f=fixture();
    f.receipt('2026-11-10','5',{resource:'organization/old'});
    f.receipt('2026-11-11',amount,{resource:'organization-id/456',account});
    const report=await f.read();
    assert.equal(report.state,'ambiguous_scope');
    assert.deepEqual(report.rows,[]);
  }
});

test('a damaged newer local amount cannot revive its earlier valid login alias',async () => {
  using f=fixture();
  f.receipt('2026-11-10','5',{resource:'organization/old-login'});
  f.receipt('2026-11-10','1.00',{at:'2026-12-01T00:02:00.000Z'});
  assert.deepEqual((await f.read()).rows,[]);
});

test('bounds the selected receipts before alias reconciliation and bounds project allocations',async () => {
  using f=fixture();
  f.receipt('2026-11-10','0');
  const project=f.sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('app',?,'Team',1,'2026-01-01')`);
  for(let n=0;n<129;n++) project.run('p'+n);
  assert.equal((await f.read({includeProjects:true})).state,'too_many');
  assert.equal((await f.read()).state,'ready');
  for(let n=0;n<512;n++) f.receipt('2026-11-10','0',{resource:'organization/team-'+n});
  assert.equal((await f.read()).state,'too_many');
  f.sql.prepare('DELETE FROM cost_records WHERE source_record_key LIKE ?').run('%"organization/team-0"%');
  assert.equal((await f.read()).state,'ready');
});

test('malformed legacy logins and numeric peer IDs cannot supply or veto organization money',async () => {
  using f=fixture();
  f.receipt('2026-11-10','5',{resource:'organization/old-login'});
  f.receipt('2026-11-11','8',{resource:'organization/bad\u0000login'});
  f.receipt('2026-11-10',null,{id:'peer',resource:'organization-id/123\u0000bad'});
  f.receipt('2026-11-10','9',{id:'peer',resource:'organization-id/123\u0000bad'});
  assert.deepEqual((await f.read()).rows.map(r=>r.amount),['5']);
});

test('a fully excluded comparison range retains the known USD scope without borrowing charges',async () => {
  using f=fixture();
  f.receipt('2026-11-10','5');
  const report=await f.read({exclude:{start:'2026-10-01',end:'2027-01-01'}});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.currencies,['USD']);
  assert.deepEqual(report.rows,[]);
});

test('an organization ID that GitHub App attestation cannot represent supplies no scope',async () => {
  using f=fixture();
  const id='9007199254740992';
  const matchingHash=await accountKey('github',id);
  const resource='organization-id/'+id;
  f.receipt('2026-11-10','1',{resource,account:matchingHash});
  f.receipt('2026-11-11',null,{resource,account:matchingHash});
  assert.equal((await f.read()).state,'no_connection');
});

test('a requested candidate uses only eligible local money, including zero and adjustments',async () => {
  using f=fixture();
  f.receipt('2026-11-08','0');
  f.receipt('2026-11-09','-0.00000000000000001');
  f.receipt('2026-11-10','99',{id:'peer'});
  f.receipt('2026-11-08',null,{id:'person',resource:'user/123',source:githubPersonalSummaryUrl});
  for (const [date,receiptState,observedAt] of [
    ['2026-11-08','comparable',receiptAt],['2026-11-09','adjustment',receiptAt],['2026-11-10','missing',null],
  ] as const) {
    assert.deepEqual((await f.read({candidateDate:date})).candidate,{receiptState,observedAt});
  }
  assert.equal((await f.read()).candidate,undefined);
});

test('candidate blockers use the latest eligible payer instant and resolve ties by conflict, partial, then empty',async () => {
  using f=fixture();
  const newer='2026-12-01T01:00:00.000Z';
  for (const day of ['08','09','10','11','12','13','14']) f.receipt('2026-11-'+day,'8');
  f.receipt('2026-11-08',null,{id:'peer',at:newer});
  f.receipt('2026-11-09',null,{id:'peer',at:newer});
  f.receipt('2026-11-09',null,{at:newer});
  f.receipt('2026-11-10',null,{id:'peer',at:newer,conflict:true});
  f.receipt('2026-11-10',null,{at:newer});
  f.sql.exec("UPDATE cost_records SET completeness='partial' WHERE connection_id='app' AND reported_cost IS NULL");
  f.receipt('2026-11-11','8.00000000000000001',{id:'peer'});
  f.receipt('2026-11-11',null,{id:'peer'});
  f.receipt('2026-11-12','8',{id:'peer',at:newer});
  f.receipt('2026-11-13','9',{id:'peer',at:newer});
  f.receipt('2026-11-14','8',{id:'peer'});
  f.receipt('2026-11-14',null,{id:'peer',at:'2026-12-03T00:00:00.000Z'});
  for (const [day,receiptState,observedAt] of [
    ['08','empty',newer],['09','partial',newer],['10','conflicting',newer],['11','conflicting',receiptAt],
    ['12','unverified',newer],['13','unverified',newer],['14','comparable',receiptAt],
  ] as const) {
    const date='2026-11-'+day;
    const report=await f.read({candidateDate:date});
    assert.deepEqual(report.candidate,{receiptState,observedAt},date);
    assert.equal(report.rows.some(row=>row.date===date),receiptState==='comparable',date);
  }
  const cutoff=await f.read({candidateDate:'2026-11-12',observedThrough:receiptAt});
  assert.deepEqual(cutoff.candidate,{receiptState:'comparable',observedAt:receiptAt});
});

test('damaged local candidate receipts only expose a trustworthy timestamp',async () => {
  using f=fixture();
  f.receipt('2026-11-07','5');
  for (const [day,at,observedAt] of [
    ['08',receiptAt,receiptAt],['09','2026-12-01',null],['10','2026-11-10T22:00:00.000Z',null],
  ] as const) {
    const date='2026-11-'+day;
    f.receipt(date,'1.00',{at});
    assert.deepEqual((await f.read({candidateDate:date})).candidate,{receiptState:'unverified',observedAt});
  }
});

test('candidate tie evidence is bounded and uses an additional indexed payer/day observation-time range',async () => {
  using f=fixture();
  const candidateDate='2026-11-10';
  f.receipt(candidateDate,'5');
  for(let n=0;n<511;n++) f.receipt(candidateDate,'5',{id:'peer',resource:'organization/team-'+n});
  const report=await f.read({candidateDate});
  assert.deepEqual(report.candidate,{receiptState:'comparable',observedAt:receiptAt});
  const seeks=f.plans.filter(p=>/cost_records_github_organization_payer_day \(billing_account_key=\? AND charge_period_start=\? AND observed_at>\? AND observed_at<\?/.test(p));
  assert.ok(seeks.length>=2,JSON.stringify(f.plans));
  f.receipt(candidateDate,'6',{id:'peer',resource:'organization/overflow'});
  assert.equal((await f.read({candidateDate})).state,'too_many');
  assert.equal((await f.read()).state,'ready');
  f.receipt('2026-11-11','5',{resource:'organization-id/456',account:payer});
  assert.equal((await f.read({candidateDate})).state,'ambiguous_scope');
});
