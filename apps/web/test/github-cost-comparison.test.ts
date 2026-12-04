import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { githubPersonalCostConnections, loadGitHubOverviewCostEvidence, loadGitHubPersonalCostEvidence } from '../src/lib/server/github-cost-comparison.ts';

const range = {start:'2026-11-01',end:'2026-12-01',observedThrough:'2026-12-02T12:00:00.000Z'};
const metric = 'github.daily_metered_cost', absence = 'github/personal-absence';
const amountAt = '2026-11-12T00:00:00.000Z', changedAt = '2026-11-13T00:00:00.000Z';
const payer123 = await accountKey('github','user/123');
const payer456 = await accountKey('github','user/456');
const organization = {source:githubOrganizationSummaryUrl,payer:await accountKey('github','123'),resource:'organization-id/123'};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.limits.exprDepth = 100;
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.limits.sqlLength = 100_000;
  const queries:string[] = [];
  let plan:string[] = [];
  const db = {prepare(query:string) {
    queries.push(query);
    return {bind:(...args:SQLInputValue[]) => ({first:() => sql.prepare(query).get(...args) ?? null,all:() => {
      plan = sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail));
      return {results:sql.prepare(query).all(...args)};
    }})};
  }} as unknown as D1Database;
  const connect = (id:string) => sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'github',?,'connected','2026-01-01',0)`).run(id,id);
  function receipt(id:string, amount:string|null, {date='2026-11-10',observedAt=amountAt,payer=payer123,
    key,source=githubPersonalSummaryUrl,resource='user/123'}:
    {date?:string;observedAt?:string;payer?:string|null;key?:string;source?:string;resource?:string} = {}) {
    const start = date+'T00:00:00.000Z', end = new Date(Date.parse(start)+86400000).toISOString();
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,?,'daily','account',?,?)`)
      .run(id,key ?? JSON.stringify(amount===null ? [absence,payer,start] : [metric,resource,'USD',start,end]),
        amount===null ? absence : 'github/1',source,payer,start,end,amount,amount===null ? resource : null,metric,
        amount===null ? 'unknown' : 'complete',observedAt);
  }
  return {sql,db,queries,get plan() {return plan;},connect,receipt,[Symbol.dispose]:() => sql.close()};
}

test('GitHub Overview selects the sole proven account and reads its own daily amounts within the query budget',async () => {
  using f = fixture();
  f.connect('pat'); f.connect('app'); f.connect('personal');
  f.receipt('pat','999',{...organization,payer:null});
  const check = async (state:string,selected:string|null,amounts:string[],queries:number) => {
    const before=f.queries.length;
    const report=await loadGitHubOverviewCostEvidence(f.db,range);
    assert.equal(report.state,state);
    assert.equal(report.connection?.id ?? null,selected);
    assert.deepEqual(report.rows.map(row=>row.amount),amounts);
    assert.equal(f.queries.length-before,queries);
  };
  await check('no_connection',null,[],1);
  f.receipt('personal','3');
  await check('ready','personal',['3'],1);
  f.receipt('app','12.34',organization);
  await check('ambiguous_scope',null,[],1);
  f.sql.exec("DELETE FROM cost_records WHERE connection_id='personal'");
  await check('ready','app',['12.34'],2);
  assert.match(f.plan.join('\n'),/cost_records_github_organization_connection_day \(connection_id=\? AND charge_period_start>\? AND charge_period_start<\?/);
  f.receipt('app','55');
  await check('ambiguous_scope',null,[],1);
  assert.deepEqual((await loadGitHubPersonalCostEvidence(f.db,range)).rows.map(row=>row.amount),['55']);
});

test('GitHub Overview rejects multiple Apps with shared or distinct payers and bounds connection discovery',async () => {
  using f = fixture();
  f.connect('one'); f.connect('two');
  f.receipt('one','12',organization);
  f.receipt('two','34',{...organization,date:'2026-11-11'});
  const reject = async (state:string) => {
    const before=f.queries.length;
    const report=await loadGitHubOverviewCostEvidence(f.db,range);
    assert.deepEqual(report,{state,connection:null,rows:[],currencies:[]});
    assert.equal(f.queries.length-before,1);
  };
  await reject('ambiguous_scope');
  const scoped=await loadGitHubOverviewCostEvidence(f.db,{...range,connectionId:'one'});
  assert.deepEqual(scoped.rows.map(row=>row.amount),['12']);
  f.sql.exec("DELETE FROM cost_records WHERE connection_id='two'");
  f.receipt('two','56',{...organization,resource:'organization-id/456',payer:await accountKey('github','456')});
  await reject('ambiguous_scope');
  for (let i=0;i<199;i++) f.connect('extra-'+i);
  await reject('too_many');
});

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
  f.receipt('one','3',{payer:payer456,resource:'user/456',date:'2026-11-11'});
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

test('GitHub includes absence-only payer changes when selecting a comparable personal window', async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('one','9');
  f.receipt('one',null,{payer:payer456,resource:'user/456',date:'2026-11-11'});
  const report = await loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'one',candidateDate:'2026-11-10'});
  assert.equal(report.state,'ambiguous_scope');
  assert.deepEqual(report.rows,[]);
});

test('GitHub personal anomaly reviews preserve exact USD, negative adjustments and product reconciliation', async () => {
  const {githubPersonalCostAnomalyDate,loadGitHubPersonalCostAnomalies} = await import('../src/lib/server/github-personal-cost-anomalies.ts');
  using f = fixture();
  f.connect('one');
  const now = new Date('2026-11-19T11:00:00.000Z');
  assert.equal(githubPersonalCostAnomalyDate(undefined,now),'2026-11-18');
  assert.equal(githubPersonalCostAnomalyDate('2026-11-19',now),null);
  assert.equal(githubPersonalCostAnomalyDate('2026-10-32',now),null);
  const date = '2026-11-18';
  const observedAt = '2026-11-19T00:00:00.000Z';
  const detail = f.sql.prepare(`INSERT INTO github_cost_product_receipts (connection_id,source_record_key,observed_at,details)
    SELECT connection_id,source_record_key,observed_at,? FROM cost_records
    WHERE connection_id='one' AND charge_period_start=? AND reported_cost IS NOT NULL`);
  for (let day=9;day<=18;day++) {
    const label = '2026-11-'+String(day).padStart(2,'0');
    const total = day === 18 ? '9007199254740993.0001' : day === 9 ? '0' : day === 10 ? '-4' : '5';
    f.receipt('one',total,{date:label,observedAt});
    if (day !== 10) detail.run(JSON.stringify([['product/actions','Actions',total]]),label+'T00:00:00.000Z');
  }
  const report = async (day=date) => loadGitHubPersonalCostAnomalies(f.db,now,{date:day,connectionId:'one'});
  const initial = await report();
  const [series] = initial.series;
  assert.ok(series);
  assert.equal(initial.provider,'github');
  assert.equal(initial.sourceRef,githubPersonalSummaryUrl);
  assert.equal(series.receiptState,'comparable');
  assert.equal(series.assessment.expected,'5');
  assert.equal(series.assessment.observed,'9007199254740993.0001');
  assert.equal(series.assessment.baseline.usableDays,8);
  assert.equal(series.assessment.kind,'spike');
  assert.equal(series.details.products?.findings[0]?.assessment.observed,'9007199254740993.0001');
  assert.equal((await report('2026-11-10')).series[0]?.assessment.reason,'excluded_adjustment');
  assert.equal((await report('2026-11-08')).series[0]?.receiptState,'missing');
  f.sql.exec("UPDATE github_cost_product_receipts SET details='[]' WHERE source_record_key LIKE '%2026-11-14%'");
  const revised = (await report()).series[0];
  assert.equal(revised?.details.state,'unavailable');
  assert.deepEqual(revised?.assessment,series.assessment);
});

test('GitHub labels partial, empty and same-time conflicts without padding the baseline',async () => {
  const {loadGitHubPersonalCostAnomalies} = await import('../src/lib/server/github-personal-cost-anomalies.ts');
  using f = fixture();
  f.connect('one'); f.connect('peer');
  const now = new Date('2026-11-15T10:00:00.000Z');
  const date = '2026-11-10';
  const local = () => loadGitHubPersonalCostAnomalies(f.db,now,{date,connectionId:'one'});
  f.receipt('one','9');
  f.receipt('peer',null,{observedAt:changedAt});
  let series = (await local()).series[0];
  assert.deepEqual([series?.receiptState,series?.assessment.observed,series?.observedAt],['empty',null,changedAt]);
  f.sql.exec("UPDATE cost_records SET completeness='partial' WHERE connection_id='peer'");
  assert.equal((await local()).series[0]?.receiptState,'partial');

  const key = JSON.stringify([absence,payer123,date+'T00:00:00.000Z','github/personal-conflict']);
  f.receipt('one',null,{observedAt:changedAt,key});
  series = (await local()).series[0];
  assert.deepEqual([series?.receiptState,series?.assessment.reason,series?.observedAt],['conflicting','missing_candidate',changedAt]);
  f.sql.prepare("UPDATE cost_records SET reported_cost='0',observed_at=? WHERE connection_id='one' AND reported_cost IS NOT NULL")
    .run('2026-11-14T00:00:00.000Z');
  series = (await local()).series[0];
  assert.deepEqual([series?.receiptState,series?.assessment.observed,series?.assessment.reason],['comparable','0','insufficient_baseline']);
  assert.equal((await loadGitHubPersonalCostAnomalies(f.db,now,{date})).state,'ambiguous_scope');
});

test('GitHub cannot compare different user IDs sharing a stale payer key or be vetoed by an unverified peer',async () => {
  using f = fixture();
  f.connect('one'); f.connect('peer');
  f.receipt('one','9');
  f.receipt('peer','100',{resource:'user/456',observedAt:changedAt});
  f.receipt('peer',null,{resource:'user/456',observedAt:changedAt});
  const selected = () => loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'one'});
  assert.deepEqual((await selected()).rows.map(r=>r.amount),['9']);
  f.receipt('peer','NaN',{observedAt:changedAt});
  assert.deepEqual((await selected()).rows.map(r=>r.amount),['9']);
  f.receipt('one','9',{resource:'user/456',date:'2026-11-11'});
  assert.equal((await selected()).state,'ambiguous_scope');
  assert.equal((await loadGitHubPersonalCostEvidence(f.db,{...range,connectionId:'peer',start:'2026-11-10'})).state,'ambiguous_scope');
});

test('GitHub gives peer conflicts their actual observation time and a later empty receipt its own reason',async () => {
  using f = fixture();
  f.connect('one'); f.connect('peer');
  f.receipt('one','5');
  f.receipt('peer','8',{observedAt:changedAt});
  const candidate = async () => (await loadGitHubPersonalCostEvidence(f.db,
    {...range,connectionId:'one',candidateDate:'2026-11-10'})).candidate;
  assert.deepEqual(await candidate(),{receiptState:'conflicting',observedAt:changedAt});
  const newer = '2026-11-14T00:00:00.000Z';
  f.receipt('peer',null,{observedAt:newer});
  assert.deepEqual(await candidate(),{receiptState:'empty',observedAt:newer});
});

test('GitHub incident assessment rechecks exact payer, anchor and signed prior day without loading products',async () => {
  const {loadGitHubPersonalCostIncidentAssessment} = await import('../src/lib/server/github-personal-cost-anomalies.ts');
  const {applyCostAnomalyAssessment} = await import('../src/lib/server/cost-anomaly-incidents.ts');
  using f = fixture();
  f.connect('one');
  const observedAt = '2026-11-19T01:00:00.000Z', now = new Date('2026-11-19T12:00:00.000Z');
  const date = '2026-11-18', start = date+'T00:00:00.000Z', end = '2026-11-19T00:00:00.000Z';
  const sourceRecordKey = JSON.stringify([metric,'user/123','USD',start,end]);
  const pending = {provider:'github' as const,connectionId:'one',generation:0,metricId:metric,currency:'USD',
    sourceRecordKey,billingAccountKey:payer123,date,token:'test-token',observedThrough:observedAt,reportedCost:'100'};
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='one'");
  f.sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_token,pending_generation,
    pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost) VALUES ('one',?,'USD',?,'test-token',0,?,?,?,'100')`)
    .run(metric,date,observedAt,payer123,sourceRecordKey);
  for (let d=9;d<=18;d++) f.receipt('one',d===18?'100':d===17?'-1':'4',
    {date:'2026-11-'+String(d).padStart(2,'0'),observedAt});
  const load = () => loadGitHubPersonalCostIncidentAssessment(f.db,pending,now);
  const assessment = await load();
  assert.equal(assessment?.account.kind,'spike');
  assert.equal(assessment?.account.expected,'4');
  assert.equal(assessment?.previousComparableAmount,null);
  assert.ok(assessment?.proof);
  assert.ok(f.queries.every(q=>!q.includes('github_cost_product_receipts')));
  const rewriteKey = f.sql.prepare(`UPDATE cost_records SET source_record_key=json_array(metric_id,?,billing_currency,
    charge_period_start,charge_period_end) WHERE charge_period_start='2026-11-09T00:00:00.000Z'`);
  rewriteKey.run(null);
  assert.equal((await load())?.account.baseline.usableDays,7,'a key with a null user never identifies a personal charge');
  rewriteKey.run('user/123');
  // History corrects the previous day while the normal candidate is still pending.
  const correction = new Date(now.getTime()+1);
  f.sql.prepare("UPDATE cost_records SET reported_cost='0',observed_at=? WHERE reported_cost='-1'").run(correction.toISOString());
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment.account,
    {assessedAt:now.toISOString(),githubEvidence:assessment}),'stale');
  const revised = await loadGitHubPersonalCostIncidentAssessment(f.db,pending,correction);
  assert.equal(revised?.previousComparableAmount,'0');
  assert.notEqual(revised?.proof,assessment.proof);
  f.receipt('one',null,{date:'2026-11-15',resource:'user/456',payer:payer456,observedAt});
  assert.equal(await load(),null);
  f.sql.prepare("DELETE FROM cost_records WHERE reported_cost IS NULL").run();
  f.sql.prepare('UPDATE cost_records SET billing_account_key=?').run(payer456);
  f.sql.prepare('UPDATE cost_anomaly_progress SET pending_billing_account_key=?').run(payer456);
  assert.equal(await loadGitHubPersonalCostIncidentAssessment(f.db,{...pending,billingAccountKey:payer456},correction),null);
  f.sql.prepare('UPDATE cost_records SET billing_account_key=?').run(payer123);
  f.sql.prepare('UPDATE cost_anomaly_progress SET pending_billing_account_key=?').run(payer123);
  f.sql.prepare("UPDATE cost_records SET observed_at='2026-11-19T02:00:00.000Z' WHERE reported_cost='100'").run();
  assert.equal(await load(),null);
});
