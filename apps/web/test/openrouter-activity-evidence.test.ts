import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { budgetRuleSettings } from '../src/lib/server/alert-thresholds.ts';
import { loadCostChanges } from '../src/lib/server/cost-changes.ts';
import { costRecordWrites, loadConnectionCostRecords, loadMonthlyCosts } from '../src/lib/server/cost-records.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { measurementWindow } from '../src/lib/server/measurement-window.ts';
import { openRouterActivityWrites } from '../src/lib/server/openrouter-activity-evidence.ts';
import { loadOpenRouterCostAnomalies, openRouterCostAnomalyDate } from '../src/lib/server/openrouter-cost-anomalies.ts';
import { loadOpenRouterUnitCosts } from '../src/lib/server/openrouter-unit-costs.ts';
import { loadDashboardSeries } from '../src/lib/server/provider-dashboard.ts';

const date = '2026-12-02';
const left = '2026-12-01';
const now = new Date('2026-12-03T15:00:00.000Z');
const at = '2026-12-03T09:00:00.000Z';
const later = '2026-12-03T10:00:00.000Z';
const ending = (day:string) => new Date(Date.parse(day)+86_400_000).toISOString();
const job = {connectionId:'one',generation:1,leaseToken:'test-lease'};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const base = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(base).filter(file=>file.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,base),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),
      all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>sql.prepare(query).run(...args),
      first:async()=>sql.prepare(query).get(...args) ?? null};
  }
  const db = {prepare,batch:(statements:D1PreparedStatement[])=>Promise.all(statements.map(statement=>statement.all()))} as unknown as D1Database;
  const connect = (id = 'one') => sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES (?,'openrouter',?,'connected','2026-01-01',0,1,'test-lease')`).run(id,id);
  connect();
  async function receipt(day:string, value:string|null, receivedAt=at, options:{legacy?:boolean;model?:string;
    connectionId?:string;leaseToken?:string;history?:boolean;
    split?:NonNullable<NonNullable<ProviderObservation['costEvidence']>['openRouterActivityBreakdown']>}={}) {
    const start = day+'T00:00:00.000Z';
    const end = ending(day);
    const current = {...job,observedAt:receivedAt,connectionId:options.connectionId ?? job.connectionId,
      leaseToken:options.leaseToken ?? job.leaseToken,historyDate:options.history ? day : undefined};
    if (current.historyDate) sql.prepare(`INSERT OR REPLACE INTO connection_backfills(connection_id,next_date,end_date,status)
      VALUES (?,?,?,'pending')`).run(current.connectionId,day,day);
    const points:ProviderObservation[] = value === null ? [] : [{
      kind:'cost',metricId:'openrouter.daily_inference_cost',resourceId:'account',currency:'USD',value,unit:'money',source:'api',
      coverage:'account',completeness:'complete',quality:'actual',observedAt:receivedAt,periodStart:start,periodEnd:end,
      costEvidence:{openRouterActivityBreakdown:options.split ?? {providers:[{label:'Provider A',amount:value}],
        models:[{label:options.model ?? 'labs/model-v1',amount:value}]}}
    }];
    const page:CollectionPage = {observations:points,openRouterActivityDate:day,
      sources:[{id:'credits',status:'available'},{id:'activity',status:value === null ? 'no_data' : 'available'}]};
    const records = await mapCostRecords('openrouter',current.connectionId,points);
    for (const op of costRecordWrites(db,current,records)) await op.run();
    if (value !== null && current.leaseToken === job.leaseToken) {
      for (const table of current.historyDate ? ['observations'] : ['observations','metric_current']) {
        sql.prepare(`INSERT OR REPLACE INTO ${table}(connection_id,metric_id,resource_id,unit,kind,value,currency,source,
          quality,coverage,completeness,observed_at,period_start,period_end)
          VALUES (?,'openrouter.daily_inference_cost','account','money','cost',?,'USD','api','actual','account','complete',?,?,?)`)
          .run(current.connectionId,value,receivedAt,start,end);
      }
    }
    if (!options.legacy) for (const op of openRouterActivityWrites(db,current,page,records)) await op.run();
  }
  const compare = (connectionId?:string) => loadCostChanges(db,{provider:'openrouter',period:'day',now,connectionId});
  return {sql,db,connect,receipt,compare,[Symbol.dispose]:()=>sql.close()};
}

const anomalyDays = Array.from({length:7},(_,i)=>new Date(Date.parse(date)-(7-i)*86_400_000).toISOString().slice(0,10));

test('OpenRouter unit costs join only quantities and charges from the same active receipt', async () => {
  using f = fixture();
  f.connect('two');
  for (const [day,value] of [[left,'0.01'],[date,'0.03']]) await f.receipt(day!,value!);
  await f.receipt(date,'900',at,{connectionId:'two'});
  const insert = f.sql.prepare(`INSERT INTO observations (connection_id,metric_id,resource_id,unit,kind,value,
    currency,source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,?, 'account',?,'period_total',?,'','api','actual','account','complete',?,?,?)`);
  function measure(day:string,connection:string,receivedAt:string,requests:string,prompt:string,completion:string) {
    for (const [metric,unit,value] of [
      ['daily_requests','requests',requests],['daily_prompt_tokens','tokens',prompt],['daily_completion_tokens','tokens',completion]
    ]) insert.run(connection,'openrouter.'+metric,unit,value,receivedAt,day+'T00:00:00.000Z',ending(day));
  }
  measure(left,'one',at,'1','2','3');
  measure(date,'one',at,'4','15','20');
  measure(date,'two',at,'900','1000','1000');
  const run = () => loadOpenRouterUnitCosts(f.db,{connectionId:'one',from:left,to:date,now});
  const before = f.sql.prepare('SELECT total_changes() AS count').get();
  assert.deepEqual(await run(),{days:2,missing:0,result:{
    total:'0.04',perRequest:{quantity:'5',value:'0.008'},perThousandTokens:{quantity:'40',value:'1'}
  }});
  assert.deepEqual(f.sql.prepare('SELECT total_changes() AS count').get(),before);
  await f.receipt(date,'0.05',later);
  assert.deepEqual(await run(),{days:2,missing:0,result:{total:'0.06',perRequest:null,perThousandTokens:null}});
  measure(date,'one',later,'2','0','0');
  assert.deepEqual(await run(),{days:2,missing:0,result:{
    total:'0.06',perRequest:{quantity:'3',value:'0.02'},perThousandTokens:{quantity:'5',value:'12'}
  }});
  await f.receipt(date,null,'2026-12-03T11:00:00.000Z');
  assert.deepEqual(await run(),{days:2,missing:1,result:null});
});

test('OpenRouter reviews exact closed-day credit spend with independent verified Activity dimensions', async () => {
  using f = fixture();
  for (const day of anomalyDays) await f.receipt(day,'10',at,{split:{
    providers:[{label:'Provider A',amount:'1'},{label:'Provider B',amount:'9'}],
    models:[{label:'labs/model-v1',amount:'10'}]
  }});
  await f.receipt(date,'10',at,{split:{
    providers:[{label:'Provider A',amount:'4.000000000000000001'},{label:'Provider B',amount:'5.999999999999999999'}],
    models:[{label:'labs/model-v1',amount:'8'},{label:'labs/new-model',amount:'2'}]
  }});
  const before = f.sql.prepare('SELECT total_changes() AS count').get();
  const result = await loadOpenRouterCostAnomalies(f.db,now);
  assert.deepEqual(f.sql.prepare('SELECT total_changes() AS count').get(),before);
  assert.equal(result.state,'assessed');
  assert.equal(result.date,date);
  const series = result.series[0]!;
  assert.equal(series.receiptState,'comparable');
  assert.equal(series.observedAt,at);
  assert.deepEqual([series.assessment.kind,series.assessment.observed,series.assessment.expected,series.assessment.delta],
    ['normal','10','10','0']);
  assert.equal(series.details.state,'ready');
  const providers = series.details.providers!;
  assert.deepEqual([providers.present,providers.comparable,providers.anomalous],[2,2,1]);
  assert.equal(providers.findings[0]?.id,'provider/Provider%20A');
  assert.deepEqual([providers.findings[0]?.assessment.kind,providers.findings[0]?.assessment.delta],['spike','3.000000000000000001']);
  assert.deepEqual([series.details.models?.present,series.details.models?.comparable,series.details.models?.anomalous],[2,1,0]);
  await f.receipt(date,'21.000000000000000001',later);
  const compared = (await loadOpenRouterCostAnomalies(f.db,now)).series[0]!;
  assert.deepEqual([compared.assessment.kind,compared.assessment.delta],['spike','11.000000000000000001']);
  f.connect('two');
  assert.equal((await loadOpenRouterCostAnomalies(f.db,now)).state,'ambiguous_scope');
  assert.equal((await loadOpenRouterCostAnomalies(f.db,now,{connectionId:'one'})).series[0]?.assessment.delta,'11.000000000000000001');
  assert.equal((await loadOpenRouterCostAnomalies(f.db,now,{connectionId:'other'})).state,'no_connection');
  f.sql.exec("INSERT OR REPLACE INTO cost_anomaly_thresholds VALUES ('USD','25',5000,'rule')");
  assert.equal((await loadOpenRouterCostAnomalies(f.db,now,{connectionId:'one'})).series[0]?.assessment.kind,'normal');
});

test('OpenRouter leaves missing, legacy, mismatched and withdrawn days unscored and retains explicit zero',async () => {
  using f = fixture();
  for (const day of anomalyDays) await f.receipt(day,'0');
  const read = async () => (await loadOpenRouterCostAnomalies(f.db,now)).series[0]!;
  assert.equal((await read()).receiptState,'missing');
  await f.receipt(date,'10',at,{legacy:true});
  assert.equal((await read()).receiptState,'unverified');
  await f.receipt(date,'12',later);
  assert.equal((await read()).assessment.kind,'new_spend');
  f.sql.prepare("UPDATE cost_records SET reported_cost='13' WHERE reported_cost='12'").run();
  const inconsistent = await read();
  assert.equal(inconsistent.receiptState,'unverified');
  assert.equal(inconsistent.assessment.observed,null);
  await f.receipt(date,null,'2026-12-03T11:00:00.000Z');
  assert.equal((await read()).receiptState,'withdrawn');
  await f.receipt(date,'0','2026-12-03T12:00:00.000Z');
  assert.deepEqual([(await read()).assessment.kind,(await read()).assessment.observed],['normal','0']);
  await f.receipt(date,'-2','2026-12-03T13:00:00.000Z');
  const adjustment = await read();
  assert.deepEqual([adjustment.receiptState,adjustment.assessment.kind,adjustment.assessment.reason,adjustment.assessment.observed],
    ['adjustment','unavailable','excluded_adjustment','-2']);
  await f.receipt(date,'5','2026-12-03T16:00:00.000Z');
  const future = await read();
  assert.equal(future.receiptState,'unverified');
  assert.equal(future.observedAt,null);
});

test('OpenRouter review rejects open and malformed dates, uses an exact 28-day UTC baseline and preserves older captures',async () => {
  const leap = new Date('2028-03-01T00:00:00.000Z');
  assert.equal(openRouterCostAnomalyDate(undefined,leap),'2028-02-29');
  assert.equal(openRouterCostAnomalyDate('2028-02-30',leap),null);
  assert.equal(openRouterCostAnomalyDate('2028-03-01',leap),null);
  assert.equal(openRouterCostAnomalyDate('2026-01-01',leap),'2026-01-01');
  using f = fixture();
  for (const day of anomalyDays.slice(1)) await f.receipt(day,'1');
  await f.receipt('2026-11-03','10000');
  await f.receipt(date,'8');
  const load = () => loadOpenRouterCostAnomalies(f.db,new Date('2027-02-01T01:00:00Z'),{date});
  const insufficient = (await load()).series[0]?.assessment;
  assert.equal(insufficient?.reason,'insufficient_baseline');
  assert.deepEqual(insufficient?.baseline,{start:'2026-11-04',end:date,usableDays:6});
  await f.receipt('2026-11-04','1');
  await f.receipt('2026-11-30','2','2026-12-03T09:01:00.000Z');
  await f.receipt('2026-12-01','3','2026-12-03T09:01:00.000Z');
  assert.equal((await load()).series[0]?.assessment.kind,'spike');
  await f.receipt('2026-11-05','1');
  await f.receipt('2026-11-06','1');
  const assessment = (await load()).series[0]?.assessment;
  assert.equal(assessment?.kind,'sustained_increase');
  assert.deepEqual(assessment?.evidence.map(row=>row.date),['2026-11-30','2026-12-01',date]);
});

test('OpenRouter withholds over-limit or changed group evidence without losing the account assessment',async () => {
  using f = fixture();
  const many = Array.from({length:33},(_,index)=>({label:'Provider '+ index,amount:'0'}));
  const split = {providers:many,models:[{label:'labs/model-v1',amount:'0'}]};
  for (const day of anomalyDays) await f.receipt(day,'0',at,{split});
  many[0] = {...many[0]!,amount:'8'};
  await f.receipt(date,'8',at,{split:{providers:many,models:[{label:'labs/model-v1',amount:'8'}]}});
  const read = async () => (await loadOpenRouterCostAnomalies(f.db,now)).series[0]!;
  const capped = await read();
  assert.equal(capped.assessment.kind,'new_spend');
  assert.equal(capped.details.providers,null);
  assert.equal(capped.details.models?.findings[0]?.assessment.delta,'8');

  await f.receipt(date,'8',at,{split:{providers:many,models:[{label:'labs/other-version',amount:'8'}]}});
  const conflicting = await read();
  assert.equal(conflicting.assessment.kind,'new_spend');
  assert.deepEqual(conflicting.details,{state:'unavailable',providers:null,models:null});
});

test('OpenRouter credit spend evidence charts keep the selected UTC period in other display time zones',async () => {
  using f = fixture();
  await f.receipt('2026-11-30','58');
  await f.receipt(left,'1');
  await f.receipt(date,'1.2345000000000000001');
  await f.receipt('2026-12-03','99','2026-12-04T01:00:00.000Z');
  for (const zone of ['America/Los_Angeles','Asia/Tokyo']) {
    const bounds = measurementWindow(left,date,zone);
    assert.ok(bounds?.from && bounds.to);
    const result = await loadDashboardSeries(f.db,{connectionId:'one',sections:[],page:1,
      interval:{fromDate:left,toDate:date,from:bounds.from,to:bounds.to}});
    const series = result.series.find(row=>row.metricId === 'openrouter.daily_inference_cost');
    assert.deepEqual(series?.samples.map(({at,calendarDate,value})=>[at,calendarDate,value]),
      [[left+'T00:00:00.000Z',true,'1'],[date+'T00:00:00.000Z',true,'1.2345000000000000001']],zone);
  }
});

test('OpenRouter compares original daily credit amounts and both exact dimensions on one connection', async () => {
  using f = fixture();
  await f.receipt(left,'0','2026-12-02T13:00:00.000Z');
  await f.receipt(date,'1.230000000000000001');
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one','p','Project',5000,'2026-12-02')`);
  const result = await f.compare();
  const [row] = result.comparisons;
  assert.equal(result.state,'ready');
  assert.equal(row?.delta,'1.230000000000000001');
  assert.equal(row?.openRouterProviderCoverage,'complete');
  assert.equal(row?.openRouterModelCoverage,'complete');
  assert.deepEqual(row?.services.items,[{id:'provider/Provider%20A',label:'Provider A',previous:'0',current:'1.230000000000000001',delta:'1.230000000000000001'}]);
  assert.equal(row?.resources.items[0]?.id,'model/labs%2Fmodel-v1');
  assert.equal(row?.projects.items[0]?.current,'0.6150000000000000005');
  f.connect('two');
  assert.equal((await f.compare()).state,'ambiguous_scope');
  assert.deepEqual(await f.compare('one'),result);
});

test('empty and conflicting OpenRouter receipts suppress stale spending, preserve raw history and recover on a later zero', async () => {
  using f = fixture();
  await f.receipt(left,'0','2026-12-02T13:00:00.000Z',{legacy:true});
  await f.receipt(date,'5',at);
  assert.equal((await f.compare()).comparisons[0]?.openRouterModelCoverage,'unavailable');
  assert.equal((await budgetRuleSettings(f.db))[0]?.available,true);
  await f.receipt(date,null,later,{leaseToken:'stale'});
  assert.equal((await f.compare()).comparisons[0]?.current,'5');
  await f.receipt(date,null,later);
  assert.equal((await f.compare()).state,'unavailable');
  assert.deepEqual(await budgetRuleSettings(f.db),[]);
  assert.deepEqual((await loadMonthlyCosts(f.db,{now})).reported.byProvider.openrouter?.totals,[{currency:'USD',amount:'0'}]);
  const connection = await loadConnectionCostRecords(f.db,'one');
  assert.ok(connection.every(row=>row.chargePeriodStart?.slice(0,10) !== date));
  const read = (includeSupersededEvidence = false) => queryMetrics(f.db,{history:true,connectionId:'one',limit:10,includeSupersededEvidence});
  assert.deepEqual((await read()).map(row=>row.value),['0']);
  assert.deepEqual((await read(true)).map(row=>row.value),['5','0']);
  await f.receipt(date,'9',later);
  assert.equal((await f.compare()).state,'unavailable');
  await f.receipt(date,'0','2026-12-03T11:00:00.000Z');
  assert.equal((await f.compare()).comparisons[0]?.current,'0');
});

test('a tied model revision leaves independently matching serving-provider and account evidence available', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z');
  await f.receipt(date,'5');
  await f.receipt(date,'5',at,{model:'labs/model-v2'});
  const row = (await f.compare()).comparisons[0];
  assert.equal(row?.delta,'3');
  assert.equal(row?.openRouterProviderCoverage,'complete');
  assert.equal(row?.services.items[0]?.delta,'3');
  assert.equal(row?.openRouterModelCoverage,'unavailable');
  assert.deepEqual(row?.resources.items,[]);
  await f.receipt(date,'5',later,{model:'labs/model-v2'});
  assert.equal((await f.compare()).comparisons[0]?.openRouterModelCoverage,'complete');
});

test('a first receipt conflicting with an equally timed legacy amount withholds the day', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z',{legacy:true});
  await f.receipt(date,'5',at,{legacy:true});
  await f.receipt(date,'8',at);
  assert.equal((await f.compare()).state,'unavailable');
  assert.deepEqual((await loadConnectionCostRecords(f.db,'one')).map(row=>row.reportedCost),['2']);
});

test('OpenRouter comparison withholds historical rows with invalid identity, key, clock, or amount', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z',{legacy:true});
  await f.receipt(date,'5',at,{legacy:true});
  const update = (column:string,value:SQLInputValue) => f.sql.prepare(`UPDATE cost_records SET ${column}=? WHERE charge_period_start=?`)
    .run(value,date+'T00:00:00.000Z');
  const key = JSON.stringify(['openrouter.daily_inference_cost','account','USD',date+'T00:00:00.000Z',ending(date)]);
  for (const [column,valid,invalid] of [['source_record_key',key,'wrong-key'],['billing_account_key',null,'invented-payer'],
    ['observed_at',at,at.replace('.000','')],['reported_cost','5','1e3']] as const) {
    update(column,invalid);
    assert.equal((await f.compare()).state,'unavailable',column);
    update(column,valid);
    assert.equal((await f.compare()).state,'ready',column);
  }
});

test('a positive historical reimport updates the tracked OpenRouter day without replacing a newer live day', async () => {
  using f = fixture();
  await f.receipt(date,'5');
  await f.receipt(date,'7',later,{history:true});
  await f.receipt(left,'138','2026-12-03T11:00:00.000Z',{history:true});
  const current = await queryMetrics(f.db,{connectionId:'one',limit:10});
  assert.deepEqual(current.map(row=>row.value),['7']);
  const measured = await queryMetrics(f.db,{connectionId:'one',history:true,limit:10});
  assert.deepEqual(measured.map(row=>row.value),['138','7']);
  const raw = await queryMetrics(f.db,{connectionId:'one',history:true,limit:10,includeSupersededEvidence:true});
  assert.deepEqual(raw.map(row=>row.value),['138','7','5']);
});

test('earlier compacted archive rows remain visible for legacy dates with no current receipt', async () => {
  using f = fixture();
  await f.receipt(date,'5',at,{legacy:true});
  f.sql.prepare(`UPDATE cost_records SET observed_at=? WHERE metric_id='openrouter.daily_inference_cost'`).run(later);
  const archive = await queryMetrics(f.db,{connectionId:'one',history:true,limit:10});
  assert.deepEqual(archive.map(row=>row.value),['5']);
});

test('an oversized project matrix preserves OpenRouter totals and independent Activity breakdowns', async () => {
  using f = fixture();
  await f.receipt(left,'2','2026-12-02T13:00:00.000Z');
  await f.receipt(date,'5');
  const allocate = f.sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('one',?,?,10,'2026-12-01')`);
  for (let i=0;i<129;i++) allocate.run('p'+i,'Project '+i);
  const report = await f.compare();
  assert.equal(report.state,'ready');
  assert.equal(report.comparisons[0]?.delta,'3');
  assert.equal(report.comparisons[0]?.openRouterProviderCoverage,'complete');
  assert.equal(report.comparisons[0]?.openRouterProjectCoverage,'too_many');
  assert.deepEqual(report.comparisons[0]?.projects.items,[]);
});
