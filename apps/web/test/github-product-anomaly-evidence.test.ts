import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { githubPersonalSummaryUrl, githubOrganizationSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { loadGitHubCostAnomalies, loadGitHubPersonalCostIncidentAssessment } from '../src/lib/server/github-personal-cost-anomalies.ts';
import { loadGitHubOrganizationCostIncidentAssessment } from '../src/lib/server/github-organization-cost-anomaly-tracking.ts';

type Scope='personal'|'organization';
const candidateDate='2026-12-01', instant='2026-12-02T00:01:00.000Z', now=new Date('2026-12-02T02:00:00.000Z');
const day=(offset:number)=>new Date(Date.parse(candidateDate)+86400000*offset).toISOString();
const metric='github.daily_metered_cost';
const baseline=[['product/actions','Actions','0'],['product/storage','Storage','10']];
const candidate=[['product/actions','Actions','40.00000000000000001'],['product/storage','Storage','0']];

async function fixture(scope:Scope) {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  sql.limits.exprDepth=100;
  sql.limits.sqlLength=100000;
  const queries:string[]=[], plans:string[]=[];
  let detailRows=0;
  const db={prepare(query:string) {
    queries.push(query);
    const stmt=sql.prepare(query);
    return {bind:(...args:SQLInputValue[])=>({first:()=>stmt.get(...args),all:()=>{
      const results=stmt.all(...args);
      if(query.includes('github_cost_product_receipts')) {
        plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(r=>String(r.detail)));
        detailRows=results.filter(r=>typeof r.details==='string').length;
      }
      return {results};
    }})};
  }} as unknown as D1Database;
  for(const id of ['selected','other']) sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'github',?,'connected','2026-01-01',0)`).run(id,id);
  sql.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='selected'");
  const organization=scope==='organization';
  const resource=organization?'organization-id/123':'user/123';
  const payer=await accountKey('github',organization?'123':resource);
  const sourceRef=organization?githubOrganizationSummaryUrl:githubPersonalSummaryUrl;
  const key=(offset:number)=>JSON.stringify([metric,resource,'USD',day(offset),day(offset+1)]);
  const insert=sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,?,?,'daily','account','complete',?)`);
  const setDetails=(offset:number,rows:string[][],id='selected',at=instant)=>sql.prepare(`
    INSERT INTO github_cost_product_receipts(connection_id,source_record_key,observed_at,details) VALUES (?,?,?,?)
    ON CONFLICT(connection_id,source_record_key) DO UPDATE SET details=excluded.details,observed_at=excluded.observed_at`)
    .run(id,key(offset),at,JSON.stringify(rows));
  function retain(offset:number,id='selected',at=instant) {
    insert.run(id,key(offset),sourceRef,payer,day(offset),day(offset+1),offset===0?'40.00000000000000001':'10',metric,at);
    setDetails(offset,offset===0?candidate:baseline,id,at);
  }
  for(let i=-8;i<=0;i++) retain(i);
  const pending={provider:'github' as const,metricId:metric,currency:'USD',connectionId:'selected',generation:0,
    billingAccountKey:payer,reportedCost:'40.00000000000000001',sourceRecordKey:key(0),date:candidateDate,token:'test',observedThrough:instant};
  sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_token,pending_generation,
    pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost) VALUES ('selected',?,'USD',?,'test',0,?,?,?,?)`)
    .run(metric,candidateDate,instant,payer,key(0),pending.reportedCost);
  const load=()=>organization?loadGitHubOrganizationCostIncidentAssessment(db,pending,now):loadGitHubPersonalCostIncidentAssessment(db,pending,now);
  const review=(focusedProduct?:string)=>loadGitHubCostAnomalies(db,now,{connectionId:'selected',date:candidateDate,focusedProduct});
  const optIn=()=>sql.exec("UPDATE cost_anomaly_notification_settings SET github_product_connection_id='selected'");
  return {sql,queries,plans,optIn,key,payer,load,review,setDetails,retain,get detailRows(){return detailRows;},[Symbol.dispose]:()=>sql.close()};
}

for(const scope of ['personal','organization'] as const) {
  test(scope+' scheduled product splits use exact account receipts only on opt-in and preserve explicit zeroes',async()=>{
    using f=await fixture(scope);
    assert.equal((await f.load())?.products,undefined);
    assert.ok(f.queries.every(q=>!q.includes('github_cost_product_receipts')));
    f.optIn();
    const result=await f.load();
    const products=result?.products;
    assert.ok(products);
    const actions=products.assessments.find(row=>row.id==='product/actions');
    assert.equal(actions?.assessment?.kind,'new_spend');
    assert.equal(actions?.amount,'40.00000000000000001');
    assert.equal(actions?.previousAmount,'0');
    assert.equal(actions?.previousObservedAt,instant);
    assert.deepEqual(JSON.parse(products.receiptProof).at(-1),[f.key(0),instant,JSON.stringify(candidate)]);
    assert.ok(f.plans.some(p=>p.includes(scope==='personal'?'cost_records_github_personal_charge_payer':'cost_records_github_organization_payer_day')));
    for(const old of [[],[['product/storage','Storage','10']],[['product/actions','Actions','-1'],['product/storage','Storage','11']],
      [['product/actions','Actions','10.00000000000000001']]]) {
      f.setDetails(-5,old);
      const row=(await f.load())?.products?.assessments[0];
      assert.equal(row?.assessment,null);
      assert.equal(row?.previousAmount,'0');
    }
    f.setDetails(-1,[['product/storage','Storage','10']]);
    assert.equal((await f.load())?.products?.assessments[0]?.previousObservedAt,null);
    f.setDetails(0,[['product/actions','Actions','40']]);
    assert.equal((await f.load())?.products,undefined);
  });

  test(scope+' scheduled receipt replay catches a split-only revision and same-net sibling evidence',async()=>{
    using f=await fixture(scope);
    f.optIn();
    const products=(await f.load())?.products;
    assert.ok(products);
    const {githubScheduledProductProofMatches}=await import('../src/lib/server/github-product-anomaly-evidence.ts');
    const proof=f.sql.prepare('SELECT '+githubScheduledProductProofMatches(scope==='organization','?1','?2','?3')+' AS current');
    const current=()=>proof.get(products.receiptProof,'selected',f.payer)?.current;
    assert.equal(current(),1);
    const review=(await f.review()).series[0];
    assert.equal(review?.details.products?.findings[0]?.id,'product/actions');
    f.setDetails(-1,[['product/storage','Storage','10']]);
    assert.equal(current(),0);
    f.setDetails(-1,baseline);
    f.retain(0,'other');
    f.sql.exec("UPDATE github_cost_product_receipts SET sku_evidence='[]' WHERE connection_id='other'");
    assert.equal(current(),1);
    f.setDetails(0,[['product/storage','Storage','40.00000000000000001']],'other');
    assert.equal(current(),0);
    assert.equal((await f.load())?.products,undefined);
    const disputed=(await f.review()).series[0];
    assert.deepEqual(disputed?.assessment,review.assessment);
    assert.deepEqual(disputed?.details,{state:'unavailable',products:null});
    f.setDetails(0,candidate,'other');
    f.sql.exec("UPDATE cost_records SET observed_at='2026-12-02T03:00:00.000Z' WHERE connection_id='other'");
    assert.ok((await f.load())?.products,'assessment uses its cutoff');
    assert.equal(current(),0,'transaction sees all retained peer revisions');
  });

  test(scope+' product detail withholds an over-budget peer cohort without losing the account assessment',async()=>{
    using f=await fixture(scope);
    f.optIn();
    for (let i=1;i<=5;i++) {
      const id='sibling-'+i;
      f.sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
        VALUES (?,'github',?,'connected','2026-01-01',0)`).run(id,id);
      f.retain(0,id);
      const result=await f.load();
      assert.equal(result?.account.observed,'40.00000000000000001');
      assert.equal(Boolean(result?.products),i<5);
    }
    const [view] = (await f.review()).series;
    assert.equal(view?.assessment.observed,'40.00000000000000001');
    assert.deepEqual(view?.details,{state:'unavailable',products:null});
  });
}

test('a dated product link surfaces a requested finding outside the generic top five',async()=>{
  using f=await fixture('personal');
  const ids=Array.from({length:6},(_,i)=>'p'+(i+1));
  for (let i=-8;i<0;i++) f.setDetails(i,[['product/storage','Storage','10'],...ids.map(id=>['product/'+id,id,'0'])]);
  f.setDetails(0,[['product/storage','Storage','19.00000000000000001'],...ids.map((id,i)=>['product/'+id,id,String(i+1)])]);
  const [ranked] = (await f.review()).series;
  const [focused] = (await f.review('product/p1')).series;
  assert.equal(ranked?.details.products?.findings.length,5);
  assert.ok(!ranked?.details.products?.findings.some(row=>row.id==='product/p1'));
  assert.equal(focused?.details.products?.findings.length,5);
  assert.equal(focused?.details.products?.findings[0]?.id,'product/p1');
  assert.equal(focused?.details.products?.findings[0]?.assessment.observed,'1');
  assert.equal(focused?.details.products?.anomalous,ranked?.details.products?.anomalous);
});

test('scheduled product limits hold before returning raw details and do not truncate the candidate',async()=>{
  using f=await fixture('personal');
  f.optIn();
  const zeros=(n:number,labelSize:number)=>Array.from({length:n},(_,i)=>{
    const name='p'+i+'x'.repeat(labelSize);
    return ['product/'+name,name,'0'];
  });
  f.setDetails(0,[...candidate,...zeros(15,0)]);
  assert.equal((await f.load())?.products,undefined);
  f.setDetails(0,candidate);
  for(let i=-8;i<0;i++) f.setDetails(i,[...baseline,...zeros(126,0)]);
  assert.equal((await f.load())?.products,undefined);
  assert.equal(f.detailRows,0);
  for(let i=-8;i<0;i++) f.setDetails(i,[...baseline,...zeros(20,205)]);
  assert.equal((await f.load())?.products,undefined);
  assert.equal(f.detailRows,0);
});

test('a sparse 28-day baseline uses seven real days and only yesterday can supply recovery evidence',async()=>{
  using f=await fixture('personal');
  f.optIn();
  f.retain(-29);
  f.setDetails(-29,[]);
  f.sql.prepare("DELETE FROM cost_records WHERE connection_id='selected' AND source_record_key=?").run(f.key(-1));
  const result=await f.load();
  const action=result?.products?.assessments[0];
  assert.equal(action?.assessment?.baseline.usableDays,7);
  assert.equal(action?.previousObservedAt,null);
  assert.equal(action?.previousAmount,null);
  assert.equal(JSON.parse(result!.products!.receiptProof).length,8);
  f.sql.prepare("DELETE FROM cost_records WHERE connection_id='selected' AND source_record_key=?").run(f.key(-2));
  assert.equal(await f.load(),null);
});
