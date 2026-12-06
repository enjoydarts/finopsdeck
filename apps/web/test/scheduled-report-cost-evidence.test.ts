import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey, aimlapiWalletCharge, moonshotDailyCharge, ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { aimlapiWalletTransactionsSourceRef } from '../src/lib/server/aimlapi-wallet-receipts.ts';
import { openRouterActivityMetric, openRouterActivitySourceRef } from '../src/lib/server/openrouter-activity-evidence.ts';
import { buildScheduledReportWindow,type ReportCadence } from '../src/lib/server/scheduled-reports.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';

const midnight = (date:string) => date+'T00:00:00.000Z';
const next = (date:string) => new Date(Date.parse(date)+86_400_000).toISOString();
const november = {startAt:midnight('2026-11-01'),endAt:midnight('2026-12-01')};
const asOf = '2026-12-02T00:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const plans:string[][] = [];
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),all:()=>{
      plans.push(sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail)));
      return {results:sql.prepare(query).all(...args)};
    }};
  }
  const db = {prepare} as unknown as D1Database;
  function connect(provider:string,id=provider) {
    sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'paused','2026-01-01',0)")
      .run(id,provider,'private label');
  }
  function wallet(id:string,payer:string,observedAt=asOf) {
    connect('aimlapi',id);
    sql.prepare(`UPDATE connections SET status='connected',last_collected_at=?,collection_sources=? WHERE id=?`)
      .run(observedAt,JSON.stringify([{id:'aimlapi-wallet',status:'available'}]),id);
    sql.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,posting_date)
      VALUES (?,0,?,?,?,'2026-12-01')`).run(id,payer,observedAt,observedAt);
    sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account','aimlapi.wallet_balance','balance','789','money','USD','api','actual','account','complete',?)`).run(id,observedAt);
  }
  function posted(id:string,payer:string,date:string,amount:string,proof:string|null=amount,observedAt=next(date)) {
    sql.prepare(`INSERT INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount)
      VALUES (?,0,?,?,?,?)`).run(id,payer,date,observedAt,proof);
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([aimlapiWalletCharge,payer,date]),aimlapiWalletTransactionsSourceRef,payer,date,midnight(date),next(date),
        amount,aimlapiWalletCharge,observedAt);
  }
  function openai(date:string,amount:string,observedAt:string,currency='USD',completeness='complete') {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('openai',?,'openai/1','provider_api',?,?,?,?,?, 'openai.daily_cost','daily','account',?,?)`)
      .run(JSON.stringify([date,observedAt,currency]),openaiOrganizationCostRef,currency,midnight(date),next(date),amount,completeness,observedAt);
  }
  function oci(date:string,amount:string,observedAt:string,{currency='USD',completeness='complete',
    payer='a'.repeat(64),key=observedAt}:{currency?:string;completeness?:string;payer?:string;key?:string}={}) {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('oci',?,'oci/1','provider_api',?,?,?,?,?,?,'oci.daily_cost','daily','account',?,?)`)
      .run(JSON.stringify([date,currency,key]),ociCostAnalysisRef,payer,currency,midnight(date),next(date),amount,completeness,observedAt);
  }
  function activity(date:string,amount:string,proof:string|null) {
    const start=midnight(date),end=next(date);
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('openrouter',?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)`)
      .run(JSON.stringify([openRouterActivityMetric,'account','USD',start,end]),openRouterActivitySourceRef,start,end,amount,openRouterActivityMetric,end);
    if (proof!==null) sql.prepare('INSERT INTO openrouter_activity_receipts VALUES (?,?,?,?,NULL)').run('openrouter',date,end,proof);
  }
  async function billed(start:string,end:string,amount:string) {
    const resource='organization/org_fixture';
    const payer=await accountKey('vercel','org_fixture');
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,focus_input_version,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('vercel',?,'vercel/2','native_focus','1.3',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(JSON.stringify([vercelBilledMetric,resource,'USD',start,end]),vercelChargeDocs,payer,start,end,start.slice(0,10),amount,vercelBilledMetric,end);
  }
  function cloudflare(date:string,charges:unknown[],payer:string|null='a'.repeat(64)) {
    sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges)
      VALUES ('cloudflare',?,?,?,?)`).run(date,next(date),payer,JSON.stringify(charges));
  }
  async function github(id:string,scope:'personal'|'organization',date:string,amount:string) {
    const personal=scope==='personal', resource=personal?'user/123':'organization-id/123';
    const metric='github.daily_metered_cost',start=midnight(date),end=next(date);
    const payer=await accountKey('github',personal?resource:'123');
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metric,resource,'USD',start,end]),personal?githubPersonalSummaryUrl:githubOrganizationSummaryUrl,
        payer,start,end,amount,metric,end);
  }
  function kimi(id:string,date:string,amount:string|null,currency:'CNY'|'USD',observedAt?:string) {
    const {periodStart,periodEnd,readyAt}=moonshotReportingDay(date);
    const payer='b'.repeat(64);
    const ref=currency==='CNY'?'https://platform.kimi.com/docs/admin-api/billing-daily-bills':'https://platform.kimi.ai/docs/admin-api/billing-daily-bills';
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
      metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(id,JSON.stringify([moonshotDailyCharge,payer,date]),amount===null?'moonshot/empty_daily_bill':'moonshot/1',
        ref,payer,currency,periodStart,periodEnd,date,amount,moonshotDailyCharge,amount===null?'unknown':'complete',observedAt??readyAt);
  }
  async function read(window=november,through=asOf,cadence?:ReportCadence) {
    const {loadAdditionalScheduledCostEvidence} = await import('../src/lib/server/scheduled-report-cost-evidence.ts');
    return loadAdditionalScheduledCostEvidence(db,window,through,cadence);
  }
  return {sql,plans,connect,wallet,posted,openai,oci,activity,billed,cloudflare,github,kimi,read,[Symbol.dispose]:()=>sql.close()};
}

test('AI/ML API scheduled evidence counts exact posted charges and zero in the same verified USD wallet only',async()=>{
  using f=fixture();
  const payer='a'.repeat(64),other='b'.repeat(64);
  f.wallet('aimlapi',payer);
  f.wallet('paused-alias',payer);
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='paused-alias'");
  f.posted('aimlapi',payer,'2026-10-31','999');
  f.posted('aimlapi',payer,'2026-11-01','10.125000000000000001');
  f.posted('aimlapi',payer,'2026-11-02','0');
  f.posted('aimlapi',payer,'2026-11-03','99',null);
  f.posted('aimlapi',payer,'2026-11-04','99','98');
  f.posted('aimlapi',other,'2026-11-05','99');
  f.posted('aimlapi',payer,'2026-11-06','99','99','2026-12-02T00:00:00.001Z');
  f.posted('aimlapi',payer,'2026-11-07','99');
  f.posted('paused-alias',payer,'2026-11-07','98','98','2026-11-08T00:00:00.001Z');
  f.posted('aimlapi',payer,'2026-12-01','999');
  const [report]=await f.read();
  assert.equal(report?.provider,'aimlapi');
  assert.deepEqual(report?.window,{startDate:'2026-11-01',endDate:'2026-12-01',timeZone:'UTC',days:30});
  assert.deepEqual(report?.evidence?.rows.map(row=>[row.date,row.currency,row.amount]),[
    ['2026-11-01','USD','10.125000000000000001'],['2026-11-02','USD','0']
  ]);
  assert.equal(f.plans.length,2);
  f.sql.exec("UPDATE connections SET status='connected' WHERE id='paused-alias'");
  assert.equal((await f.read())[0]?.evidence?.state,'ambiguous_scope');
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='paused-alias'; UPDATE connections SET generation=1 WHERE id='aimlapi'");
  assert.deepEqual((await f.read())[0]?.evidence?.rows,[]);
});

test('an unrelated or empty workspace needs only the inventory read',async () => {
  using f=fixture();
  f.connect('fixture');
  f.connect('anthropic');
  f.connect('oci');
  assert.deepEqual(await f.read(),[]);
  assert.equal(f.plans.length,1);
});

const utcDaily={startAt:midnight('2026-12-05'),endAt:midnight('2026-12-06')};
const dailyAsOf='2026-12-06T00:01:00.000Z';

test('daily UTC placement finds the older OpenAI and OCI charge dates without weakening receipt maturity',async()=>{
  using f=fixture();
  f.connect('openai');
  f.connect('oci');
  const early='2026-12-04T23:59:59.999Z';
  const cutoff=midnight('2026-12-05');
  const later='2026-12-05T09:00:00.000Z';
  const future='2026-12-06T00:01:00.001Z';
  f.openai('2026-12-03','99',early,'EUR');
  f.oci('2026-12-02','99',early,{currency:'EUR'});
  const before=await f.read(utcDaily,dailyAsOf,'daily');
  assert.deepEqual(before.map(({provider,window,evidence})=>[provider,window.startDate,window.endDate,evidence?.rows.length]),[
    ['openai','2026-12-03','2026-12-04',0],['oci','2026-12-02','2026-12-03',0]
  ]);

  assert.equal(f.plans.length,3,'inventory plus one indexed read per provider');
  const plans=f.plans.slice(1).flat();
  for (const index of ['cost_records_openai_charge_days','oci_cost_anomaly_scope_by_day']) {
    assert.ok(plans.includes(`SEARCH m USING INDEX ${index} (connection_id=? AND charge_period_start>? AND charge_period_start<?)`));
  }

  f.openai('2026-12-03','0',cutoff,'USD');
  f.oci('2026-12-02','0',cutoff);
  f.openai('2026-12-03','900',future,'USD');
  f.oci('2026-12-02','900',future);
  const at=await f.read(utcDaily,dailyAsOf,'daily');
  assert.deepEqual(at.map(({evidence})=>evidence?.rows.map(({currency,amount})=>[currency,amount])),
    [[['USD','0']],[['USD','0']]]);

  const credit='-1.000000000000000005';
  f.openai('2026-12-03',credit,later,'EUR');
  f.oci('2026-12-02',credit,later,{currency:'EUR'});
  const revised=await f.read(utcDaily,dailyAsOf,'daily');
  assert.deepEqual(revised.map(({evidence})=>evidence?.rows.map(({currency,amount})=>[currency,amount])),
    [[['EUR',credit]],[['EUR',credit]]]);
  assert.deepEqual((await f.read(utcDaily,'2026-12-06T00:02:00.000Z','daily')).map(({window})=>window),revised.map(({window})=>window));

  for (const cadence of ['weekly','monthly'] as const) {
    const unchanged=await f.read(utcDaily,dailyAsOf,cadence);
    assert.deepEqual(unchanged.map(({provider,window})=>[provider,window.startDate,window.endDate]),
      [['openai','2026-12-05','2026-12-06']]);
  }

});

test('daily OCI and OpenAI do not revive tied, partial, withdrawn, or unsafe ledger evidence',async()=>{
  using f=fixture();
  f.connect('openai');
  f.connect('oci');
  const cutoff=midnight('2026-12-05');
  const later='2026-12-05T12:00:00.000Z';
  f.openai('2026-12-03','1',cutoff);
  f.oci('2026-12-02','1',cutoff);
  f.openai('2026-12-03','1',cutoff,'EUR');
  f.oci('2026-12-02','7',cutoff,{key:'duplicate'});
  const read=()=>f.read(utcDaily,dailyAsOf,'daily');
  assert.deepEqual((await read()).map(({evidence})=>evidence?.rows),[[],[]]);
  f.openai('2026-12-03','0',later);
  f.oci('2026-12-02','0',later);
  assert.deepEqual((await read()).map(({evidence})=>evidence?.rows[0]?.amount),['0','0']);

  const partial='2026-12-05T13:00:00.000Z';
  f.openai('2026-12-03','25',partial,'USD','partial');
  f.oci('2026-12-02','25',partial,{completeness:'partial'});
  assert.deepEqual((await read()).map(({evidence})=>evidence?.rows),[[],[]]);

  const withheld='2026-12-05T14:00:00.000Z';
  f.openai('2026-12-03','3',withheld);
  f.oci('2026-12-02','3',withheld);
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('openai','2026-12-03',withheld);
  f.sql.prepare('INSERT INTO oci_cost_empty_receipts VALUES (?,?,?)').run('oci','2026-12-02',withheld);
  assert.deepEqual((await read()).map(({evidence})=>evidence?.rows),[[],[]]);
  f.openai('2026-12-03','0','2026-12-05T15:00:00.000Z');
  f.oci('2026-12-02','0','2026-12-05T15:00:00.000Z');
  assert.deepEqual((await read()).map(({evidence})=>evidence?.rows[0]?.amount),['0','0']);
  f.oci('2026-12-02','1','2026-12-05T16:00:00.000Z',{currency:'EUR',payer:'b'.repeat(64)});
  f.connect('openai','other-openai');
  assert.deepEqual((await read()).map(({evidence})=>evidence?.state),['ambiguous_scope','ambiguous_scope']);
});

test('daily OCI input cap fails closed before ranking its report rows',async()=>{
  using f=fixture();
  f.connect('oci');
  const start=Date.parse(midnight('2026-12-05'));
  for (let revision=0;revision<512;revision++) {
    f.oci('2026-12-02','1',new Date(start+revision).toISOString());
  }
  const read=()=>f.read(utcDaily,dailyAsOf,'daily');
  assert.equal((await read())[0]?.evidence?.rows[0]?.amount,'1');
  f.oci('2026-12-02','2',new Date(start+512).toISOString());
  assert.equal((await read())[0]?.evidence?.state,'too_many');
});

test('daily London DST placement has no gaps or repeated charge dates',async()=>{
  using f=fixture();
  f.connect('openai');
  f.connect('oci');
  const windows=async(cutoffs:string[])=>{
    const costWindows=[];
    for (const iso of cutoffs) {
      const nextRunAt=Date.parse(iso);
      const boundaries=buildScheduledReportWindow({cadence:'daily',mode:'active',severity:'all',timeZone:'Europe/London',
        revision:'fixture',lastPeriodEnd:null,nextRunAt},nextRunAt);
      assert.ok(boundaries);
      const number=f.plans.length;
      const evidence=await f.read(boundaries,iso,'daily');
      if (evidence.every(({window})=>window.days===0)) {
        assert.equal(f.plans.length-number,1,'zero-day interval reads inventory only');
      }
      costWindows.push(evidence.map(({window})=>window));
    }
    return costWindows;
  };
  const spring=await windows(['2026-03-29T00:00:00Z','2026-03-29T23:00:00Z','2026-03-30T23:00:00Z']);
  const autumn=await windows(['2026-10-24T23:00:00Z','2026-10-26T00:00:00Z','2026-10-27T00:00:00Z']);
  for (const change of [spring,autumn]) {
    assert.equal(change.length,3);
    for (const source of [0,1]) {
      assert.equal(change[0]?.[source]?.endDate,change[1]?.[source]?.startDate);
      assert.equal(change[1]?.[source]?.endDate,change[2]?.[source]?.startDate);
    }
  }
  assert.deepEqual(spring[1]?.map(({days})=>days),[0,0]);
  assert.deepEqual(autumn[1]?.map(({startDate,endDate,days})=>[startDate,endDate,days]),
    [['2026-10-22','2026-10-24',2],['2026-10-21','2026-10-23',2]]);
});

test('OpenAI uses the latest local revision as of generation and requires a mature acquisition',async () => {
  using f=fixture();
  f.connect('openai');
  f.openai('2026-10-31','999',asOf);
  f.openai('2026-11-01','-1.00000000000000002',midnight('2026-11-03'),'EUR');
  f.openai('2026-11-02','70','2026-11-03T23:59:59.999Z');
  f.openai('2026-11-03','2',midnight('2026-11-05'));
  f.openai('2026-11-03','90',asOf,'JPY','partial');
  f.openai('2026-11-04','8',midnight('2026-11-06'));
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('openai','2026-11-04',asOf);
  f.openai('2026-11-30','0',asOf);
  const [at] = await f.read();
  assert.deepEqual(at?.window,{startDate:'2026-11-01',endDate:'2026-12-01',timeZone:'UTC',days:30});
  const money = (row:{date:string;currency:string;amount:string})=>[row.date,row.currency,row.amount];
  assert.deepEqual(at?.evidence?.rows.map(money),[['2026-11-01','EUR','-1.00000000000000002'],['2026-11-30','USD','0']]);
  const [before] = await f.read(november,'2026-12-01T23:59:59.999Z');
  assert.deepEqual(before?.evidence?.rows.map(money),[['2026-11-01','EUR','-1.00000000000000002'],['2026-11-03','USD','2'],['2026-11-04','USD','8']]);
  assert.match(f.plans.flat().join('\n'),/SEARCH m USING INDEX cost_records_openai_charge_days/);
});

test('UTC reports compare the actual instants of report boundaries and acquisitions',async () => {
  using f=fixture();
  f.connect('openai');
  f.openai('2026-11-01','5',midnight('2026-11-03'));
  f.openai('2026-11-02','6',midnight('2026-11-04'));
  f.openai('2026-11-03','7',midnight('2026-11-05'));
  const restoredTime='2026-12-02T00:00:00.000-08:00';
  f.openai('2026-11-03','30',restoredTime,'EUR');
  f.sql.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').run('openai','2026-11-02',restoredTime);
  const [entry]=await f.read({startAt:'2026-11-01T23:00:00.000-05:00',endAt:'2026-11-03T23:00:00.000-05:00'});
  assert.deepEqual(entry?.window,{startDate:'2026-11-02',endDate:'2026-11-04',timeZone:'UTC',days:2});
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.currency,row.amount]),[
    ['2026-11-02','USD','6'],['2026-11-03','USD','7']
  ]);
  assert.deepEqual(entry?.evidence?.currencies,['USD']);
});

test('OpenAI reports at most 228 decimal characters and keeps an oversized or malformed latest revision uncovered',async () => {
  using f=fixture();
  f.connect('openai');
  const exact='-0.'+'1'.repeat(225);
  f.openai('2026-11-01',exact,asOf);
  f.openai('2026-11-02','4',midnight('2026-11-05'));
  f.openai('2026-11-02',exact+'2',asOf);
  f.openai('2026-11-03','5',midnight('2026-11-05'));
  f.openai('2026-11-03','1e2',asOf);
  const [entry]=await f.read();
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.amount]),[['2026-11-01',exact]]);
});

test('OpenRouter proves credits with matching Activity and ledger amounts over the full month',async () => {
  using f=fixture();
  f.connect('openrouter');
  f.activity('2026-10-01','0','0');
  f.activity('2026-10-02','104',null);
  f.activity('2026-10-03','15','16');
  f.activity('2026-10-04','17','17');
  f.activity('2026-10-31','-0.00000000000000001','-0.00000000000000001');
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,metric_id,grain,scope,completeness,observed_at) VALUES ('openrouter',json_array('openrouter/activity_absence','2026-10-04'),
    'openrouter/activity_absence','provider_api',?,'USD',?,'daily','account','unknown',?)`).run(openRouterActivitySourceRef,openRouterActivityMetric,asOf);
  const [entry] = await f.read({startAt:midnight('2026-10-01'),endAt:midnight('2026-11-01')});
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.amount]),[['2026-10-01','0'],['2026-10-31','-0.00000000000000001']]);
  assert.equal(entry?.window.days,31);
  assert.equal(f.plans.length,2);
  assert.match(f.plans[1]!.join('\n'),/SEARCH r USING PRIMARY KEY/);
  assert.match(f.plans[1]!.join('\n'),/SEARCH m USING INDEX sqlite_autoindex_cost_records_1/);
  assert.match(f.plans[1]!.join('\n'),/SEARCH w USING INDEX sqlite_autoindex_cost_records_1/);
});

test('the native-period close must fall strictly after start and at or before end across both Pacific clock changes',async () => {
  using f=fixture();
  f.connect('vercel');
  for (const [date,endDate,startAt,endAt,amount] of [
    ['2026-03-08','2026-03-09','2026-03-08T08:00:00.000Z','2026-03-09T07:00:00.000Z','0'],
    ['2026-11-01','2026-11-02','2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z','-9.00000000003']
  ] as const) {
    await f.billed(startAt,endAt,amount);
    const [closed] = await f.read({startAt,endAt},endAt);
    assert.deepEqual(closed?.window,{startDate:date,endDate,timeZone:'America/Los_Angeles',days:1});
    assert.deepEqual(closed?.evidence?.rows.map(row=>row.amount),[amount]);
    const [before] = await f.read({startAt,endAt:new Date(Date.parse(endAt)-1).toISOString()});
    assert.equal(before?.window.days,0);
    assert.deepEqual(before?.evidence?.rows ?? [],[]);
    const [after] = await f.read({startAt:endAt,endAt:next(endAt)});
    assert.deepEqual(after?.evidence?.rows ?? [],[]);
  }
  assert.match(f.plans.flat().join('\n'),/vercel_comparison_connection_day/);
});

test('a March report for Phoenix includes 32 Pacific days from February 28 through March 31',async () => {
  using f=fixture();
  f.connect('vercel');
  const startAt='2026-03-01T07:00:00.000Z',endAt='2026-04-01T07:00:00.000Z';
  await f.billed('2026-02-28T08:00:00.000Z','2026-03-01T08:00:00.000Z','0');
  await f.billed('2026-03-31T07:00:00.000Z',endAt,'4');
  const [entry]=await f.read({startAt,endAt},endAt);
  assert.deepEqual(entry?.window,{startDate:'2026-02-28',endDate:'2026-04-01',timeZone:'America/Los_Angeles',days:32});
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.date,row.amount]),[['2026-02-28','0'],['2026-03-31','4']]);
});

test('ambiguous accounts, a failed provider reader, and out-of-cadence ranges cannot produce an amount',async () => {
  using f=fixture();
  f.connect('openai');
  f.openai('2026-11-01','5',asOf);
  f.connect('openai','second');
  f.connect('openrouter');
  f.connect('vercel');
  f.sql.exec('DROP TABLE openrouter_activity_receipts');
  const found=await f.read();
  assert.deepEqual(found.map(entry=>[entry.provider,entry.evidence?.state ?? null]),[
    ['openai','ambiguous_scope'],['openrouter',null],['vercel','ready']
  ]);
  assert.deepEqual(found.map(entry=>entry.evidence?.rows ?? []),[[],[],[]]);
  const before=f.plans.length;
  const oversized=await f.read({startAt:midnight('2026-01-01'),endAt:asOf});
  assert.ok(oversized.every(entry=>entry.evidence===null));
  assert.equal(f.plans.length-before,1);
});

test('Cloudflare reports each proven daily BilledCost partition once across different billing cycles',async () => {
  using f=fixture();
  f.connect('cloudflare');
  const aggregate='cloudflare.daily_billed_usage_cost',workers='cloudflare.daily_workers_billed_usage_cost',d1='cloudflare.daily_d1_billed_usage_cost';
  const old=midnight('2026-10-05'),current=midnight('2026-11-05');
  f.cloudflare('2026-11-03',[['USD',aggregate,'999',old,false]]);
  f.cloudflare('2026-11-04',[['USD',workers,'0.1',old,false],['USD',d1,'0.20000000000000001',old,false]]);
  f.cloudflare('2026-11-05',[['USD',aggregate,'-1.12345678901234567',current,true],['EUR',aggregate,'0',current,false]]);
  f.cloudflare('2026-11-06',[['USD',aggregate,'8',current]]); // Legacy receipt lacks adjustment provenance.
  f.cloudflare('2026-11-07',[['USD',aggregate,'2',current,false],['USD',d1,'2',current,false]]);
  f.cloudflare('2026-11-08',[['USD',workers,'2',old,false],['USD',d1,'3',current,false]]);
  f.cloudflare('2026-11-09',[['USD',aggregate,'8',current,false]],null);
  f.cloudflare('2026-11-10',[['USD',aggregate,'8',midnight('2026-12-01'),false]]);
  f.cloudflare('2026-11-11',[['USD',aggregate,'99',current,false]]);
  const [entry]=await f.read({startAt:midnight('2026-11-04'),endAt:midnight('2026-11-11')});
  assert.equal(entry?.provider,'cloudflare');
  assert.deepEqual(entry.window,{startDate:'2026-11-04',endDate:'2026-11-11',days:7,timeZone:'UTC'});
  assert.deepEqual(entry.evidence?.rows.map(row=>[row.date,row.currency,row.amount]),[
    ['2026-11-04','USD','0.30000000000000001'],['2026-11-05','EUR','0'],['2026-11-05','USD','-1.12345678901234567']
  ]);
  assert.equal(f.plans.length,2);
  const plan=f.plans[1]!.join('\n');
  assert.match(plan,/SEARCH r USING PRIMARY KEY \(connection_id=\? AND charge_date>\? AND charge_date<\?/);
  assert.match(plan,/SEARCH peer (?:EXISTS )?USING INDEX cloudflare_billing_receipt_peers/);
  f.connect('cloudflare','second');
  assert.equal((await f.read())[0]?.evidence?.state,'ambiguous_scope');
});

test('GitHub reports one evidenced personal or organization payer with at most two source reads',async () => {
  using f=fixture();
  f.connect('github','app');
  f.connect('github','personal');
  assert.equal((await f.read())[0]?.evidence?.state,'no_connection');
  await f.github('app','organization','2026-11-01','-0.00000000000000001');
  await f.github('app','organization','2026-11-30','0');
  await f.github('app','organization','2026-12-01','100');
  const before=f.plans.length;
  const [org]=await f.read();
  assert.deepEqual(org?.evidence?.rows.map(row=>[row.date,row.currency,row.amount]),[
    ['2026-11-01','USD','-0.00000000000000001'],['2026-11-30','USD','0']
  ]);
  assert.equal(f.plans.length-before,3);
  assert.match(f.plans.at(-1)!.join('\n'),/cost_records_github_organization_connection_day/);
  await f.github('personal','personal','2026-11-03','4');
  const [both]=await f.read();
  assert.equal(both?.evidence?.state,'ambiguous_scope');
  assert.deepEqual(both.evidence.rows,[]);
  f.sql.exec("DELETE FROM cost_records WHERE connection_id='app'");
  const personalStart=f.plans.length;
  assert.deepEqual((await f.read())[0]?.evidence?.rows.map(row=>row.amount),['4']);
  assert.equal(f.plans.length-personalStart,2);
  assert.match(f.plans.at(-1)!.join('\n'),/cost_records_github_personal_charge_days/);
});

test('Kimi uses Shanghai closing instants, published organization bills and an indexed as-of read',async () => {
  using f=fixture();
  f.connect('moonshot','inference');
  f.connect('moonshot','admin');
  f.connect('cloudflare');
  const range={startAt:'2026-11-01T23:59:59.999+08:00',endAt:'2026-11-03T00:00:00.000+08:00'};
  const [utc,empty]=await f.read(range);
  assert.equal(utc?.window.days,1);
  assert.deepEqual(empty?.window,{startDate:'2026-11-01',endDate:'2026-11-03',timeZone:'Asia/Shanghai',days:2});
  assert.equal(empty.evidence?.state,'no_connection');
  f.kimi('admin','2026-10-31','88','CNY');
  f.kimi('admin','2026-11-01','92233720368547.75807','CNY');
  f.kimi('admin','2026-11-02','0','CNY');
  f.kimi('admin','2026-11-03','7','CNY');
  const read=async (through:string) => (await f.read(range,through)).find(row=>row.provider==='moonshot')?.evidence;
  const early=await read('2026-11-03T06:59:59.999+08:00');
  assert.deepEqual(early?.rows.map(row=>row.amount),['92233720368547.75807']);
  const before=f.plans.length;
  const published=await read('2026-11-03T07:00:00.000+08:00');
  assert.deepEqual(published?.rows.map(row=>[row.date,row.currency,row.amount]),[
    ['2026-11-01','CNY','92233720368547.75807'],['2026-11-02','CNY','0']
  ]);
  assert.equal(f.plans.length-before,3);
  assert.match(f.plans.slice(before).flat().join('\n'),/SEARCH m USING (?:COVERING )?INDEX moonshot_bill_observation/);
  assert.match(f.plans.slice(before).flat().join('\n'),/SEARCH peer USING INDEX moonshot_bill_peer_revision/);
  f.kimi('admin','2026-11-01',null,'CNY');
  assert.deepEqual((await read(asOf))?.rows.map(row=>row.amount),['0']);
  f.kimi('inference','2026-11-01','9','USD');
  assert.equal((await read(asOf))?.state,'ambiguous_scope');
  const tooLong=await f.read({startAt:midnight('2026-10-01'),endAt:midnight('2026-12-01')});
  assert.ok(tooLong.every(entry=>entry.evidence===null));
});

test('Cloudflare withholds each mixed currency partition until every product has adjustment provenance',async () => {
  using f=fixture();
  f.connect('cloudflare');
  const cycle=midnight('2026-11-01'),workers='cloudflare.daily_workers_billed_usage_cost',d1='cloudflare.daily_d1_billed_usage_cost';
  f.cloudflare('2026-11-01',[
    ['USD',workers,'-2',cycle,true],['USD',d1,'8',cycle,null],
    ['EUR',workers,'4',cycle,false],['EUR',d1,'-5',cycle],
    ['JPY',workers,'8',cycle],['JPY',d1,'9',cycle,true]
  ]);
  const [entry]=await f.read();
  assert.deepEqual(entry?.evidence?.currencies,['EUR','JPY','USD']);
  assert.deepEqual(entry?.evidence?.rows.map(row=>[row.currency,row.amount]),[['EUR','-1']]);
});

test('an oversized Cloudflare day leaves a weekly gap but still participates in payer validation',async () => {
  using f=fixture();
  f.connect('cloudflare');
  const cycle=midnight('2026-11-01'),range={startAt:cycle,endAt:midnight('2026-11-08')};
  for (let day=1;day<=7;day++) {
    f.cloudflare('2026-11-0'+day,[['USD','cloudflare.daily_billed_usage_cost',String(day),cycle,false]]);
  }
  f.sql.exec("UPDATE cloudflare_daily_billing_receipts SET charges=NULL WHERE charge_date='2026-11-03'");
  const [partial]=await f.read(range);
  assert.equal(partial?.window.days,7);
  assert.deepEqual(partial?.evidence?.rows.map(row=>row.amount),['1','2','4','5','6','7']);
  f.sql.prepare("UPDATE cloudflare_daily_billing_receipts SET billing_account_key=? WHERE charges IS NULL").run('c'.repeat(64));
  const [ambiguous]=await f.read(range);
  assert.equal(ambiguous?.evidence?.state,'ambiguous_scope');
  assert.deepEqual(ambiguous?.evidence?.rows,[]);
});
