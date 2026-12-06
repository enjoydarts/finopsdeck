import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey, aimlapiWalletCharge, anthropicAnalyticsCostRef, moonshotDailyCharge, ociCostAnalysisRef,
  openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { aimlapiWalletTransactionsSourceRef } from '../src/lib/server/aimlapi-wallet-receipts.ts';
import { openRouterActivityMetric, openRouterActivitySourceRef, openRouterWithdrawal } from '../src/lib/server/openrouter-activity-evidence.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';

const range={start:'2026-11-01',end:'2026-11-06'};
const asOf=new Date('2026-11-09T00:00:00.000Z');
const midnight=(date:string)=>date+'T00:00:00.000Z';
const next=(date:string)=>new Date(Date.parse(date)+86_400_000).toISOString();

function setup() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  function prepare(query:string,args:SQLInputValue[]=[]){
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),all:()=>({results:sql.prepare(query).all(...args)})};
  }
  function connect(provider:string,id:string){
    sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'paused','2026-01-01',0)")
      .run(id,provider,id);
  }
  function ledger({id,date,amount,observedAt=next(date),version,metric,ref,
    sourceKey=JSON.stringify([date,observedAt]),payer=null,revision=null,currency='USD'}:{
      id:string;date:string;amount:string|null;observedAt?:string;version:string;metric:string;ref:string;
      sourceKey?:string;payer?:string|null;revision?:string|null;currency?:string;
    }){
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at,source_revision)
      VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,'daily','account',?,?,?)`)
      .run(id,sourceKey,version,ref,payer,currency,midnight(date),next(date),amount,metric,amount===null?'unknown':'complete',observedAt,revision);
  }
  return {db:{prepare} as unknown as D1Database,sql,connect,ledger,[Symbol.dispose]:()=>sql.close()};
}

test('Overview spend dates follow the provider calendar and publication lag',async()=>{
  const {overviewSpendSource}=await import('../src/lib/server/overview-spend-sources.ts');
  const calendar=(provider:string,instant:string)=>overviewSpendSource(provider,new Date(instant));
  assert.deepEqual(calendar('moonshot','2026-11-30T16:00:00.000Z'),
    {today:'2026-12-01',readyEnd:'2026-11-30',timeZone:'Asia/Shanghai',basis:'reported'});
  assert.deepEqual(calendar('moonshot','2026-11-30T23:00:00.000Z'),
    {today:'2026-12-01',readyEnd:'2026-12-01',timeZone:'Asia/Shanghai',basis:'reported'});
  assert.deepEqual(calendar('vercel','2026-11-02T07:59:59.999Z'),
    {today:'2026-11-01',readyEnd:'2026-11-01',timeZone:'America/Los_Angeles',basis:'billed'});
  assert.deepEqual(calendar('vercel','2026-11-02T08:00:00.000Z'),
    {today:'2026-11-02',readyEnd:'2026-11-02',timeZone:'America/Los_Angeles',basis:'billed'});
  assert.equal(calendar('vercel','2026-11-01T07:00:00.000Z')?.today,'2026-11-01');
  assert.equal(calendar('openai','2026-12-01T00:00:00.000Z')?.readyEnd,'2026-11-30');
  assert.equal(calendar('oci','2026-12-01T00:00:00.000Z')?.readyEnd,'2026-11-29');
  assert.equal(calendar('cloudflare','2026-12-01T00:00:00.000Z')?.basis,'billed');
  for (const provider of ['aimlapi','anthropic','github','openrouter']) {
    assert.deepEqual(calendar(provider,'2026-12-01T00:00:00.000Z'),
      {today:'2026-12-01',readyEnd:'2026-12-01',timeZone:'UTC',basis:'reported'});
  }
  assert.equal(calendar('neon','2026-12-01T00:00:00.000Z'),null);
  assert.equal(calendar('openai','invalid'),null);
});

test('Overview accepts only the selected OpenAI scope and a charge-day receipt acquired at maturity',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('openai','chosen');
  f.connect('openai','neighbor');
  const usage={metric:'openai.daily_cost',version:'openai/1',ref:openaiOrganizationCostRef};
  f.ledger({...usage,id:'chosen',date:'2026-11-01',amount:'0',observedAt:midnight('2026-11-03')});
  f.ledger({...usage,id:'chosen',date:'2026-11-02',amount:'42',observedAt:'2026-11-03T23:59:59.999Z'});
  f.ledger({...usage,id:'chosen',date:'2026-11-03',amount:'31',observedAt:midnight('2026-11-05')});
  f.ledger({...usage,id:'chosen',date:'2026-11-03',amount:null,observedAt:midnight('2026-11-06')});
  f.ledger({...usage,id:'chosen',date:'2026-11-04',amount:'14',observedAt:midnight('2026-11-06')});
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('chosen','2026-11-04',midnight('2026-11-07'));
  f.ledger({...usage,id:'neighbor',date:'2026-11-02',amount:'99',observedAt:midnight('2026-11-04')});
  const actual=await readOverviewSpendEvidence(f.db,'openai','chosen',range,asOf);
  assert.equal(actual?.connection?.id,'chosen');
  assert.deepEqual(actual?.rows.map(({date,amount})=>[date,amount]),[['2026-11-01','0']]);
  assert.equal((await readOverviewSpendEvidence(f.db,'anthropic','chosen',range,asOf))?.state,'no_connection');
});

test('Overview reports the selected OCI and Anthropic daily ledger without using another connection',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  for (const {provider,ref} of [{provider:'oci',ref:ociCostAnalysisRef},{provider:'anthropic',ref:anthropicAnalyticsCostRef}]) {
    f.connect(provider,provider);
    f.connect(provider,provider+'-other');
    const observedAt=midnight('2026-11-04');
    const details={date:'2026-11-01',observedAt,ref,metric:provider+'.daily_cost',version:provider+'/1',
      payer:provider==='oci'?'a'.repeat(64):null,revision:provider==='anthropic'?observedAt:null};
    f.ledger({...details,id:provider,amount:'1.2'});
    f.ledger({...details,id:provider+'-other',amount:'55'});
    const actual=await readOverviewSpendEvidence(f.db,provider,provider,range,asOf);
    assert.equal(actual?.connection?.id,provider);
    assert.deepEqual(actual?.rows.map(row=>row.amount),['1.2']);
  }
});

test('Overview OpenRouter requires a matched selected-account Activity receipt without withdrawal',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('openrouter','chosen');
  f.connect('openrouter','neighbor');
  function activity(id:string,date:string,proof:string|null){
    f.ledger({id,date,amount:'0',version:'openrouter/2',ref:openRouterActivitySourceRef,metric:openRouterActivityMetric,
      sourceKey:JSON.stringify([openRouterActivityMetric,'account','USD',midnight(date),next(date)])});
    if (proof!==null) f.sql.prepare('INSERT INTO openrouter_activity_receipts VALUES (?,?,?,?,NULL)').run(id,date,next(date),proof);
  }
  activity('chosen','2026-11-01','0');
  activity('chosen','2026-11-02',null);
  activity('chosen','2026-11-03','1');
  activity('chosen','2026-11-04','0');
  activity('neighbor','2026-11-02','0');
  activity('chosen','2026-10-03','0');
  activity('chosen','2026-10-04','0');
  f.ledger({id:'chosen',date:'2026-11-04',amount:null,version:openRouterWithdrawal,ref:openRouterActivitySourceRef,
    metric:openRouterWithdrawal,sourceKey:JSON.stringify([openRouterWithdrawal,'2026-11-04'])});
  const actual=await readOverviewSpendEvidence(f.db,'openrouter','chosen',range,asOf);
  assert.equal(actual?.connection?.id,'chosen');
  assert.deepEqual(actual?.rows.map(({date,amount})=>[date,amount]),[['2026-11-01','0']]);
  const joint=await readOverviewSpendEvidence(f.db,'openrouter','chosen',range,asOf,{previousRange});
  assert.deepEqual(joint?.rows.map(({date})=>date),['2026-10-03','2026-11-01']);
  assert.deepEqual(joint?.previousCurrencies,['USD']);
  const missing=await readOverviewSpendEvidence(f.db,'openrouter','chosen',{...range,start:'2026-11-05'},asOf,{previousRange});
  assert.deepEqual(missing?.currentCurrencies,['USD']);
  assert.deepEqual(missing?.rows.map(({date})=>date),['2026-10-03']);
});

test('Overview Cloudflare withholds legacy adjustment gaps and conflicting same-payer revisions',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('cloudflare','chosen');
  f.connect('cloudflare','same-payer');
  f.connect('cloudflare','other-payer');
  const aggregate='cloudflare.daily_billed_usage_cost';
  const anchor=midnight('2026-10-05');
  const charge=(id:string,date:string,values:unknown[],payer='a'.repeat(64))=>
    f.sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges)
      VALUES (?,?,?,?,?)`).run(id,date,next(date),payer,JSON.stringify([values]));
  charge('chosen','2026-11-01',['USD',aggregate,'0',anchor,false]);
  charge('other-payer','2026-11-01',['USD',aggregate,'23',anchor,false],'b'.repeat(64));
  charge('chosen','2026-11-02',['USD',aggregate,'44',anchor]);
  charge('chosen','2026-11-03',['USD',aggregate,'25',anchor,false]);
  charge('same-payer','2026-11-03',['USD',aggregate,'30',anchor,false]);
  charge('same-payer','2026-11-04',['USD',aggregate,'70',anchor,false]);
  const actual=await readOverviewSpendEvidence(f.db,'cloudflare','chosen',range,asOf);
  assert.equal(actual?.connection?.id,'chosen');
  assert.deepEqual(actual?.rows.map(({date,amount})=>[date,amount]),[['2026-11-01','0']]);
});

test('Overview Cloudflare uses independently verified product receipts only for the selected product',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('cloudflare','chosen');
  f.connect('cloudflare','same-payer');
  const workers='cloudflare.daily_workers_billed_usage_cost', d1='cloudflare.daily_d1_billed_usage_cost';
  const aggregate='cloudflare.daily_billed_usage_cost',anchor=midnight('2026-10-05');
  const charge=(date:string,charges:unknown[][],id='chosen')=>
    f.sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges)
      VALUES (?,?,?,?,?)`).run(id,date,next(date),'a'.repeat(64),JSON.stringify(charges));
  const priorAnchor=midnight('2026-10-01');
  charge('2026-10-03',[
    ['EUR',workers,'1',priorAnchor,false],['USD',d1,'7',priorAnchor,false],['CAD',workers,null,priorAnchor,false]
  ]);
  charge('2026-11-01',[['USD',workers,'0',anchor,false],['USD',d1,'1.25',anchor,false]]);
  charge('2026-11-02',[['USD',aggregate,'8',anchor,false]]);
  charge('2026-11-03',[['USD',workers,null,anchor,false,'5']]);
  charge('2026-11-04',[['USD',workers,'-1.25',anchor,true],['USD',d1,'3',anchor,false]]);
  charge('2026-11-05',[['USD',workers,null,anchor,false,'89']]);
  charge('2026-11-05',[['USD',workers,null,anchor,false,'80']],'same-payer');
  const read=(productMetricId?:string)=>readOverviewSpendEvidence(f.db,'cloudflare','chosen',range,asOf,{productMetricId});
  const workersEvidence=await read(workers);
  assert.deepEqual(workersEvidence?.rows.map(({date,amount})=>[date,amount]),[
    ['2026-11-01','0'],['2026-11-03','5'],['2026-11-04','-1.25']
  ]);
  const proofDate='2026-11-03', proof=workersEvidence?.rows.find(row=>row.date===proofDate);
  assert.equal(proof?.chargeStart,midnight(proofDate));
  assert.equal(proof?.chargeEnd,next(proofDate));
  assert.equal(proof?.sourceRecordKey,JSON.stringify([proofDate,'USD',next(proofDate)]));
  assert.deepEqual(workersEvidence?.currencies,['USD']);
  const joint=await readOverviewSpendEvidence(f.db,'cloudflare','chosen',range,asOf,{previousRange,productMetricId:workers});
  assert.deepEqual(joint?.currentCurrencies,['USD']);
  assert.deepEqual(joint?.previousCurrencies,['CAD','EUR']);
  assert.deepEqual(joint?.currencies,['CAD','EUR','USD']);
  assert.deepEqual(joint?.rows.map(({date,amount})=>[date,amount]),[
    ['2026-10-03','1'],['2026-11-01','0'],['2026-11-03','5'],['2026-11-04','-1.25']
  ]);
  assert.deepEqual((await read(d1))?.rows.map(({date,amount})=>[date,amount]),[
    ['2026-11-01','1.25'],['2026-11-04','3']
  ]);
  assert.deepEqual((await read())?.rows.map(({date,amount})=>[date,amount]),[
    ['2026-11-01','1.25'],['2026-11-02','8'],['2026-11-04','1.75']
  ]);
});

test('Overview selects saved GitHub personal or organization evidence for the requested connection',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('github','personal');
  f.connect('github','enterprise-app');
  f.connect('github','unknown-type');
  const date='2026-11-01',metric='github.daily_metered_cost';
  f.ledger({id:'personal',date,amount:'1.1',version:'github/1',metric,ref:githubPersonalSummaryUrl,
    payer:await accountKey('github','user/123'),sourceKey:JSON.stringify([metric,'user/123','USD',midnight(date),next(date)])});
  f.ledger({id:'enterprise-app',date,amount:'2.2',version:'github/1',metric,ref:githubOrganizationSummaryUrl,
    payer:await accountKey('github','123'),sourceKey:JSON.stringify([metric,'organization-id/123','USD',midnight(date),next(date)])});
  assert.deepEqual((await readOverviewSpendEvidence(f.db,'github','personal',range,asOf))?.rows.map(row=>row.amount),['1.1']);
  assert.deepEqual((await readOverviewSpendEvidence(f.db,'github','enterprise-app',range,asOf))?.rows.map(row=>row.amount),['2.2']);
  assert.equal((await readOverviewSpendEvidence(f.db,'github','unknown-type',range,asOf))?.state,'no_connection');
  for (const [id,ref,resource,payer] of [
    ['personal',githubPersonalSummaryUrl,'user/123',await accountKey('github','user/123')],
    ['enterprise-app',githubOrganizationSummaryUrl,'organization-id/123',await accountKey('github','123')]
  ] as const) {
    const prior='2026-10-03';
    f.ledger({id,date:prior,amount:'3.3',version:'github/1',metric,ref,payer,
      sourceKey:JSON.stringify([metric,resource,'USD',midnight(prior),next(prior)])});
    const joint=await readOverviewSpendEvidence(f.db,'github',id,range,asOf,{previousRange});
    assert.deepEqual(joint?.rows.map(({date})=>date),[prior,'2026-11-01']);
    assert.deepEqual(joint?.previousCurrencies,['USD']);
    const missing=await readOverviewSpendEvidence(f.db,'github',id,{...range,start:'2026-11-02'},asOf,{previousRange});
    assert.deepEqual(missing?.currentCurrencies,id==='enterprise-app' ? ['USD'] : []);
    assert.deepEqual(missing?.rows.map(({date})=>date),[prior]);
  }
});

test('Overview waits for the stored Kimi Shanghai day, without using another connection’s bill',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('moonshot','admin');
  f.connect('moonshot','inference');
  const date='2026-11-01',payer='a'.repeat(64);
  const {periodEnd,readyAt}=moonshotReportingDay(date);
  const bill=(day:string,billingPayer=payer)=>{
    const {periodStart,periodEnd,readyAt}=moonshotReportingDay(day);
    f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('admin',?,'moonshot/1','provider_api',?,?,'CNY',?,?,?,'0',?,'daily','account','complete',?)`)
    .run(JSON.stringify([moonshotDailyCharge,billingPayer,day]),'https://platform.kimi.com/docs/admin-api/billing-daily-bills',
      billingPayer,periodStart,periodEnd,day,moonshotDailyCharge,readyAt);
  };
  bill(date);
  bill('2026-10-03');
  bill('2026-10-04','b'.repeat(64));
  assert.equal(await readOverviewSpendEvidence(f.db,'moonshot','admin',range,new Date(Date.parse(readyAt)-1)),null);
  const actual=await readOverviewSpendEvidence(f.db,'moonshot','admin',range,new Date(readyAt));
  assert.deepEqual(actual?.rows.map(({currency,chargeEnd,amount})=>[currency,chargeEnd,amount]),[['CNY',periodEnd,'0']]);
  assert.deepEqual((await readOverviewSpendEvidence(f.db,'moonshot','inference',range,asOf))?.rows,[]);
  const joint=await readOverviewSpendEvidence(f.db,'moonshot','admin',range,asOf,{previousRange});
  assert.deepEqual(joint?.rows.map(({date})=>date),['2026-10-03','2026-11-01']);
  assert.deepEqual(joint?.previousCurrencies,['CNY']);
});

test('Overview Vercel reads the selected BilledCost from a DST-spanning Pacific day',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('vercel','chosen');
  f.connect('vercel','other');
  const date='2026-11-01',start='2026-11-01T07:00:00.000Z',end='2026-11-02T08:00:00.000Z';
  const payer=await accountKey('vercel','org_fixture');
  const charge=(day:string,periodStart:string,periodEnd:string)=>f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,focus_input_version,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('chosen',?,'vercel/2','native_focus','1.3',?,?,'USD',?,?,?,'-9.00000000003',?,'daily','account','complete',?)`)
    .run(JSON.stringify([vercelBilledMetric,'organization/org_fixture','USD',periodStart,periodEnd]),vercelChargeDocs,
      payer,periodStart,periodEnd,day,vercelBilledMetric,periodEnd);
  charge(date,start,end);
  charge('2026-10-03','2026-10-03T07:00:00.000Z','2026-10-04T07:00:00.000Z');
  const actual=await readOverviewSpendEvidence(f.db,'vercel','chosen',range,new Date(end));
  assert.deepEqual(actual?.rows.map(({chargeStart,chargeEnd,amount})=>[chargeStart,chargeEnd,amount]),[[start,end,'-9.00000000003']]);
  assert.deepEqual((await readOverviewSpendEvidence(f.db,'vercel','other',range,asOf))?.rows,[]);
  const joint=await readOverviewSpendEvidence(f.db,'vercel','chosen',range,asOf,{previousRange});
  assert.deepEqual(joint?.rows.map(({date})=>date),['2026-10-03','2026-11-01']);
  assert.deepEqual(joint?.previousCurrencies,['USD']);
  const missing=await readOverviewSpendEvidence(f.db,'vercel','chosen',{...range,start:'2026-11-02'},asOf,{previousRange});
  assert.deepEqual(missing?.currentCurrencies,['USD']);
  assert.deepEqual(missing?.rows.map(({date})=>date),['2026-10-03']);
});

test('Overview AI/ML API keeps the selected verified posting and observes pause and payer conflicts',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  const payer='a'.repeat(64),observedAt=asOf.toISOString();
  function wallet(id:string,amount:string){
    f.connect('aimlapi',id);
    f.sql.prepare(`UPDATE connections SET status='connected',last_collected_at=?,collection_sources=? WHERE id=?`)
      .run(observedAt,JSON.stringify([{id:'aimlapi-wallet',status:'available'}]),id);
    f.sql.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,posting_date)
      VALUES (?,0,?,?,?,'2026-11-08')`).run(id,payer,observedAt,observedAt);
    f.sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account','aimlapi.wallet_balance','balance','789','money','USD','api','actual','account','complete',?)`).run(id,observedAt);
    posting(id,'2026-11-01',amount);
  }
  function posting(id:string,date:string,amount:string,billingPayer=payer) {
    f.sql.prepare(`INSERT INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount)
      VALUES (?,0,?,?,?,?)`).run(id,billingPayer,date,next(date),amount);
    f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([aimlapiWalletCharge,billingPayer,date]),aimlapiWalletTransactionsSourceRef,billingPayer,date,midnight(date),next(date),
        amount,aimlapiWalletCharge,next(date));
  }
  wallet('selected','0');
  const read=()=>readOverviewSpendEvidence(f.db,'aimlapi','selected',range,asOf);
  assert.deepEqual((await read())?.rows.map(row=>row.amount),['0']);
  posting('selected','2026-10-03','2');
  posting('selected','2026-10-04','3','b'.repeat(64));
  const readJoint=()=>readOverviewSpendEvidence(f.db,'aimlapi','selected',range,asOf,{previousRange});
  const joint=await readJoint();
  assert.deepEqual(joint?.rows.map(({date})=>date),['2026-10-03','2026-11-01']);
  assert.deepEqual(joint?.previousCurrencies,['USD']);
  const missing=await readOverviewSpendEvidence(f.db,'aimlapi','selected',{...range,start:'2026-11-02'},asOf,{previousRange});
  assert.deepEqual(missing?.currentCurrencies,['USD']);
  assert.deepEqual(missing?.rows.map(({date})=>date),['2026-10-03']);
  posting('selected','2026-10-02','3','b'.repeat(64));
  assert.equal((await readJoint())?.state,'ambiguous_scope');
  assert.deepEqual((await read())?.rows.map(row=>row.amount),['0']);
  wallet('neighbor','1');
  assert.deepEqual((await read())?.rows,[]);
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='selected'");
  assert.equal((await read())?.state,'no_connection');
});

test('Overview rejects oversized input before selecting an Anthropic daily revision',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('anthropic','many-revisions');
  for (let index=0;index<513;index++) {
    f.ledger({id:'many-revisions',date:'2026-11-03',amount:'5',observedAt:midnight('2026-11-05'),
      version:'anthropic/1',metric:'anthropic.daily_cost',ref:anthropicAnalyticsCostRef,
      sourceKey:'history-'+index,revision:midnight('2026-11-04')});
  }
  const report=await readOverviewSpendEvidence(f.db,'anthropic','many-revisions',range,asOf);
  assert.equal(report?.state,'too_many');
  assert.deepEqual(report?.rows,[]);
});


const previousRange={start:'2026-10-01',end:'2026-10-03'};

test('Overview joint OCI evidence excludes intervening charge days and detects a changed selected payer',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('oci','chosen');
  const usage={id:'chosen',metric:'oci.daily_cost',version:'oci/1',ref:ociCostAnalysisRef};
  const record=(date:string,amount:string|null,currency:string,payer='a'.repeat(64))=>
    f.ledger({...usage,date,amount,currency,payer,observedAt:midnight('2026-11-08')});
  record('2026-10-03','5','EUR');
  record('2026-10-04','500','GBP','b'.repeat(64));
  record('2026-11-01','3','USD');
  record('2026-11-02',null,'CAD');
  const read=()=>readOverviewSpendEvidence(f.db,'oci','chosen',range,asOf,{previousRange});
  const report=await read();
  assert.equal(report?.state,'ready');
  assert.deepEqual(report?.rows.map(({date,amount})=>[date,amount]),[['2026-10-03','5'],['2026-11-01','3']]);
  assert.deepEqual(report?.currentCurrencies,['CAD','USD']);
  assert.deepEqual(report?.previousCurrencies,['EUR']);
  record('2026-10-02','8','EUR','b'.repeat(64));
  assert.equal((await read())?.state,'ambiguous_scope');
  assert.deepEqual((await readOverviewSpendEvidence(f.db,'oci','chosen',range,asOf))?.rows.map(({amount})=>amount),['3']);
});

test('Overview shares the Anthropic revision limit across both cuts and can still read the current period',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('anthropic','chosen');
  const usage={id:'chosen',observedAt:midnight('2026-11-05'),
    version:'anthropic/1',metric:'anthropic.daily_cost',ref:anthropicAnalyticsCostRef,amount:'5'};
  for (let index=0;index<512;index++) {
    f.ledger({...usage,date:'2026-10-03',sourceKey:'previous-'+index,revision:midnight('2026-10-04')});
  }
  f.ledger({...usage,date:'2026-11-03',revision:midnight('2026-11-04')});
  const report=await readOverviewSpendEvidence(f.db,'anthropic','chosen',range,asOf,{previousRange});
  assert.equal(report?.state,'too_many');
  assert.deepEqual((await readOverviewSpendEvidence(f.db,'anthropic','chosen',range,asOf))?.rows.map(({amount})=>amount),['5']);
});

test('Overview joint OpenAI evidence respects the withdrawn charge day and its witnessed currency',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('openai','chosen');
  const usage={id:'chosen',metric:'openai.daily_cost',version:'openai/1',ref:openaiOrganizationCostRef};
  f.ledger({...usage,date:'2026-10-03',amount:'5',currency:'EUR',observedAt:midnight('2026-10-05')});
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('chosen','2026-10-03',midnight('2026-11-02'));
  f.ledger({...usage,date:'2026-11-01',amount:'0',observedAt:midnight('2026-11-03')});
  const report=await readOverviewSpendEvidence(f.db,'openai','chosen',range,asOf,{previousRange});
  assert.deepEqual(report?.rows.map(({date,amount})=>[date,amount]),[['2026-11-01','0']]);
  assert.deepEqual(report?.previousCurrencies,['EUR']);
  assert.deepEqual(report?.currentCurrencies,['USD']);
});

test('Overview rejects invalid or oversized paired source date cuts',async()=>{
  const {readOverviewSpendEvidence}=await import('../src/lib/server/overview-spend-sources.ts');
  using f=setup();
  f.connect('anthropic','chosen');
  for (const previous of [
    {start:'0000-12-31',end:'0000-12-31'},
    {start:'2026-10-32',end:'2026-10-32'},
    {start:'2026-10-04',end:'2026-10-03'},
    {start:'2026-10-03',end:'2026-11-01'},
    {start:'2026-09-01',end:'2026-10-31'}
  ]) {
    assert.equal(await readOverviewSpendEvidence(f.db,'anthropic','chosen',range,asOf,{previousRange:previous}),null);
  }
});
