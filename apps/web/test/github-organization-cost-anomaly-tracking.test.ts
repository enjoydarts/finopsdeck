import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, CostRecord } from '../../../packages/plugin-sdk/src/index.ts';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import type { CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';

import { githubOrganizationAnomalyProof, githubOrganizationAnomalyProofCtes, githubOrganizationCostAnomalyPendingWrites,
  loadGitHubOrganizationCostIncidentAssessment } from '../src/lib/server/github-organization-cost-anomaly-tracking.ts';

const date='2026-12-01',at='2026-12-02T00:01:00.000Z',later='2026-12-02T01:00:00.001Z';
const now=new Date('2026-12-02T01:00:00.000Z');
const metric='github.daily_metered_cost',resource='organization-id/123';
const payer=await accountKey('github','123'),personal=await accountKey('github','user/123');
const job={connectionId:'app',generation:0,leaseToken:'lease',observedAt:at};
const window={start:date,end:'2026-12-02',accountReceipt:{billingAccountId:resource,observedAt:at,completeness:'complete'}} as const;
const page:CollectionPage={observations:[],sources:[{id:'usage_summary',status:'available'}],completedDailyCostWindow:window};

function money(day=date,amount='42.00000000000000001',identity=resource):CostRecord {
  const start=day+'T00:00:00.000Z',end=new Date(Date.parse(start)+86400000).toISOString();
  return {connectionId:'app',sourceRecordKey:JSON.stringify([metric,identity,'USD',start,end]),mappingVersion:'github/1',
    sourceType:'provider_api',sourceRef:githubOrganizationSummaryUrl,billingAccountKey:payer,billingCurrency:'USD',
    chargePeriodStart:start,chargePeriodEnd:end,reportedCost:amount,metricId:metric,grain:'daily',scope:'account',
    completeness:'complete',observedAt:at,billedCost:null,effectiveCost:null,contractedCost:null,listCost:null,
    sourceRevision:null,focusInputVersion:null,billingPeriodStart:null,billingPeriodEnd:null,estimatedCost:null,
    manualCost:null,serviceName:null,resourceId:null};
}

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  sql.limits.exprDepth=100;
  sql.limits.sqlLength=100_000;
  const plans:string[]=[];
  function prepare(query:string,args:SQLInputValue[]=[]) {
    const stmt=sql.prepare(query);
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),run:()=>stmt.run(...args),
      first:()=>{plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(r=>String(r.detail)));return stmt.get(...args);},
      all:()=>({results:stmt.all(...args)})};
  }
  const db={prepare} as unknown as D1Database;
  for(const id of ['app','peer']) sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'github',?,'connected','2026-01-01',0,'lease')`).run(id,id);
  sql.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='app' WHERE id=1");
  function retain(r:CostRecord) {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(connection_id,source_record_key) DO UPDATE SET
      observed_at=excluded.observed_at,reported_cost=excluded.reported_cost`)
      .run(r.connectionId,r.sourceRecordKey,r.mappingVersion,r.sourceType,r.sourceRef,r.billingAccountKey,r.billingCurrency,
        r.chargePeriodStart,r.chargePeriodEnd,r.reportedCost,r.resourceId,r.metricId,r.grain,r.scope,r.completeness,r.observedAt);
  }
  async function mark(r=money(),j=job,p=page,requestedAt=at) {
    for(const write of await githubOrganizationCostAnomalyPendingWrites(db,j,p,[r],requestedAt)) await write.run();
    return sql.prepare('SELECT pending_token FROM cost_anomaly_progress WHERE connection_id=?').get('app')?.pending_token ?? null;
  }
  async function assessed() {
    for(let n=22;n<=30;n++) retain(money('2026-11-'+n,'10','organization/old-login'));
    retain(money());
    const token=await mark();
    assert.equal(typeof token,'string');
    const pending:CostAnomalyPending={provider:'github',metricId:metric,currency:'USD',sourceRecordKey:money().sourceRecordKey,
      billingAccountKey:payer,connectionId:'app',generation:0,date,token:String(token),observedThrough:at,reportedCost:money().reportedCost};
    const assess=()=>loadGitHubOrganizationCostIncidentAssessment(db,pending,now);
    const evidence=await assess();
    assert.ok(evidence);
    function matches(proof:string) {
      return sql.prepare(`WITH ${githubOrganizationAnomalyProofCtes} SELECT ${githubOrganizationAnomalyProof} AS valid
        FROM cost_anomaly_progress p WHERE p.connection_id=?1`).get('app',null,null,date,null,null,now.toISOString(),
        null,null,null,null,null,null,proof)?.valid===1;
    }
    return {evidence,assess,matches};
  }
  return {sql,retain,mark,assessed,plans,[Symbol.dispose]:()=>sql.close()};
}

test('marks only a retained canonical App receipt for the selected, leased, unconsumed previous UTC day',async()=>{
  using f=fixture();
  const r=money();
  assert.equal(await f.mark(),null);
  f.retain(r);
  for(const [record,j,p,time] of [
    [{...r,reportedCost:'0'},job,page,at],[{...r,billingAccountKey:personal},job,page,at],
    [r,{...job,generation:1},page,at],[r,{...job,leaseToken:'old'},page,at],
    [r,{...job,historyDate:date},page,at],[r,job,page,later],
    [r,job,{...page,error:'upstream_error' as const},at],
    [r,job,{...page,completedDailyCostWindow:{...window,accountReceipt:{...window.accountReceipt,completeness:'partial' as const}}},at],
  ] as const) assert.equal(await f.mark(record,j,p,time),null);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='peer' WHERE id=1");
  assert.equal(await f.mark(),null);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='app' WHERE id=1");
  f.sql.prepare('INSERT INTO github_personal_cost_anomaly_assessed_days VALUES (?,?)').run(personal,date);
  const token=await f.mark();
  assert.equal(typeof token,'string');
  assert.equal(await f.mark(),token);
  f.sql.exec('DELETE FROM cost_anomaly_progress');
  f.sql.prepare('INSERT INTO github_personal_cost_anomaly_assessed_days VALUES (?,?)').run(payer,date);
  assert.equal(await f.mark(),null);
});

test('assesses exact canonical money and login-alias baseline from the two organization day indexes',async()=>{
  using f=fixture();
  const {evidence,matches}=await f.assessed();
  assert.equal(evidence.account.kind,'spike');
  assert.equal(evidence.account.observed,'42.00000000000000001');
  assert.equal(evidence.account.baseline.usableDays,9);
  assert.equal(evidence.previousComparableAmount,'10');
  assert.equal(matches(evidence.proof),true);
  for(const index of ['connection_day','payer_day']) assert.ok(f.plans.some(p=>p.includes('cost_records_github_organization_'+index)),index);
});

test('rechecks candidate and baseline proof through commit even after the scheduled cutoff',async()=>{
  for(const scenario of ['same value peer','local later','correction','absence','mixed identity','mixed scope','overflow']) {
    using f=fixture();
    const {assess,evidence,matches}=await f.assessed();
    const baseline=money('2026-11-30','10','organization/old-login');
    const peer={...baseline,connectionId:'peer',observedAt:later};
    if(scenario==='same value peer') f.retain({...money(),connectionId:'peer',observedAt:later});
    if(scenario==='local later') f.retain({...baseline,observedAt:later});
    if(scenario==='correction') f.retain({...peer,reportedCost:'10.00001'});
    if(scenario==='absence') f.retain({...peer,connectionId:'app',mappingVersion:'github/organization-absence',reportedCost:null,
      sourceRecordKey:JSON.stringify(['github/organization-absence',payer,baseline.chargePeriodStart]),
      completeness:'partial',resourceId:resource});
    if(scenario==='mixed identity') f.retain({...money('2026-11-21','10','organization-id/456'),observedAt:later});
    if(scenario==='mixed scope') f.retain({...money('2026-11-01','3','user/123'),billingAccountKey:personal,sourceRef:githubPersonalSummaryUrl,observedAt:later});
    if(scenario==='overflow') for(let n=0;n<512;n++) f.retain({...money('2026-11-21','10','organization/t'+n),observedAt:later});
    assert.equal(matches(evidence.proof),false,scenario);
    if(scenario!=='local later') assert.equal((await assess())?.proof,evidence.proof,scenario);
  }
});

test('requires one verified numeric payer, a nonnegative complete retained candidate, and a unique billing scope',async()=>{
  for(const scenario of ['mismatched hash','negative','mixed scope','withdrawn','damaged alias','peer overflow','incomplete source','unverified login']) {
    using f=fixture();
    const r=money();
    if(scenario==='negative') r.reportedCost='-0.01';
    if(scenario==='mismatched hash') r.billingAccountKey=personal;
    if(scenario==='unverified login') r.sourceRecordKey=money(date,'42.00000000000000001','organization/old-login').sourceRecordKey;
    f.retain(r);
    if(scenario==='mixed scope') f.retain({...money('2026-11-01','3','user/123'),billingAccountKey:personal,sourceRef:githubPersonalSummaryUrl});
    if(scenario==='withdrawn') f.retain({...r,connectionId:'peer',mappingVersion:'github/organization-absence',reportedCost:null,
      sourceRecordKey:JSON.stringify(['github/organization-absence',payer,r.chargePeriodStart]),completeness:'unknown',resourceId:resource});
    if(scenario==='damaged alias') f.retain({...money(date,'1.00','organization/old-login'),observedAt:later});
    if(scenario==='peer overflow') for(let n=0;n<512;n++) f.retain({...money(date,r.reportedCost!,'organization/team-'+n),connectionId:'peer'});
    const input=scenario==='incomplete source' ? {...page,sources:[{id:'usage_summary',status:'no_data' as const}]} : page;
    assert.equal(await f.mark(r,job,input),null,scenario);
  }
});
