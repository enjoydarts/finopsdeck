import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { enqueueConnection, runCollection, type CollectionJob } from '../src/lib/server/collector.ts';
import { openaiCostAbsenceWrites } from '../src/lib/server/openai-cost-coverage.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { getBackfill, queueBackfill } from '../src/lib/server/history.ts';
import { openAICostAnomalyDate, loadOpenAICostAnomalies } from '../src/lib/server/openai-cost-anomalies.ts';
import { loadDashboardSeries, loadProviderDashboardResources } from '../src/lib/server/provider-dashboard.ts';
import { loadProviderSpend } from '../src/lib/server/provider-spend.ts';
import { openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { findProviderDashboard } from '../../../packages/providers/src/public.ts';

const midnight = (date: string) => date + 'T00:00:00.000Z';
const costs = new Map([['2026-10-30','100'],['2026-11-01','1.25'],['2026-11-25','0'],['2026-11-28','0.75']]);
const tokens = new Map([['2026-11-01',10],['2026-11-26',0],['2026-11-29',17]]);

function migratedD1(sql: DatabaseSync): D1Database {
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const stmt = sql.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query,values),
      run: () => ({meta:stmt.run(...args)}),
      explain: () => sql.prepare('EXPLAIN QUERY PLAN ' + query).all(...args).map(row => row.detail),
      execute: () => stmt.columns().length ? {results:stmt.all(...args)} : {meta:stmt.run(...args)},
      first(column?: string) {
        const row = stmt.get(...args);
        return (column ? row?.[column] : row) ?? null;
      },
      all: () => ({results:stmt.all(...args)})
    };
  }
  return {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sql.exec('BEGIN');
      try {
        const result = statements.map(stmt => stmt.execute());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
}

function dailyReport(url: URL) {
  const path = url.pathname;
  const start = Number(url.searchParams.get('start_time'));
  const end = Number(url.searchParams.get('end_time'));
  const data = Array.from({length:(end - start) / 86_400},(_,index) => {
    const start_time = start + index * 86_400;
    const day = new Date(start_time * 1000).toISOString().slice(0,10);
    const results = [];
    if (path.endsWith('/costs') && costs.has(day)) {
      results.push({object:'organization.costs.result',amount:{currency:'usd',value:costs.get(day)}});
    }
    if (path.endsWith('/completions') && tokens.has(day)) {
      results.push({object:'organization.usage.completions.result',input_tokens:tokens.get(day)});
    }
    return {object:'bucket',start_time,end_time:start_time + 86_400,results};
  });
  return {object:'page',has_more:false,next_page:null,data};
}

test('automatic OpenAI collection publishes closed-day history, latest readings and calendar-month reported spend',async t => {
  let now = Date.parse('2026-11-30T10:00:00.000Z');
  t.mock.method(Date,'now',() => now);
  using sqlite = new DatabaseSync(':memory:');
  const db = migratedD1(sqlite);
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('c','openai','Organization','connected','2026-11-30',0)`);
  const key = createToken();
  sqlite.prepare('INSERT INTO credentials VALUES (?,?)').run('c',await encryptCredentials(key,'c',{apiKey:'fixture'}));
  const jobs: CollectionJob[] = [];
  const env = {DB:db,DATA_ENCRYPTION_KEY_V1:key,COLLECT_QUEUE:{send:async (job: CollectionJob) => { jobs.push(job); }}} as unknown as Env;
  const reports: URL[] = [];
  t.mock.method(globalThis,'fetch',async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.method ?? 'GET','GET');
    const url = new URL(String(input));
    if (url.pathname.endsWith('/spend_alerts')) return Response.json({object:'list',has_more:false,data:[]});
    if (url.pathname.endsWith('/spend_limit')) return Response.json({
      object:'organization.spend_limit',interval:'month',currency:'USD',enforcement:{status:'inactive'}
    });
    reports.push(url);
    return Response.json(dailyReport(url));
  });

  async function collect() {
    assert.equal(await enqueueConnection(env,'c',true),'queued');
    assert.equal(jobs.length,1);
    const job = jobs.shift()!;
    assert.equal(job.historyDate,undefined);
    await runCollection(env,job,() => new Date(now).toISOString());
  }
  await collect();
  assert.ok(reports.some(url => url.pathname.endsWith('/costs')));
  for (const url of reports) {
    assert.deepEqual(['start_time','end_time','bucket_width'].map(key => url.searchParams.get(key)),[
      String(Date.parse(midnight('2026-10-30')) / 1000),String(Date.parse(midnight('2026-11-30')) / 1000),'1d'
    ],url.pathname);
  }
  assert.ok(reports.some(url => url.pathname.endsWith('/completions')));

  for (const [metricId,expected] of [
    ['openai.daily_cost',costs],['openai.daily_completion_input_tokens',tokens]
  ] as const) {
    const archived = await queryMetrics(db,{connectionId:'c',metricId,history:true,reportingWindow:true,limit:100});
    const rows = [...expected.entries()].reverse();
    assert.deepEqual(archived.map(row => [row.periodStart,row.value]),rows.map(([day,value]) => [midnight(day),String(value)]));
    const current = await queryMetrics(db,{connectionId:'c',metricId,limit:5});
    assert.deepEqual(current.map(row => [row.periodStart,row.value]),[[midnight(rows[0]![0]),String(rows[0]![1])]]);
  }

  const resources = await loadProviderDashboardResources(db,'openai',[{id:'c'}]);
  const {series} = await loadDashboardSeries(db,{
    resources, sections:findProviderDashboard('openai')!.sections, page:1,
    interval:{from:midnight('2026-10-30'),to:midnight('2026-12-01'),fromDate:'2026-10-30',toDate:'2026-11-30'}
  });
  for (const [metricId,expected] of [['openai.daily_cost',costs],['openai.daily_completion_input_tokens',tokens]] as const) {
    assert.deepEqual(series.find(row => row.metricId === metricId)?.samples.map(row => [row.at,row.value]),
      [...expected].map(([day,value]) => [midnight(day),String(value)]));
  }

  now += 3_600_000;
  await collect();
  const connection = sqlite.prepare("SELECT status,last_collected_at FROM connections WHERE id='c'").get();
  assert.deepEqual([connection?.status,connection?.last_collected_at],['connected',new Date(now).toISOString()]);
  const ledger = sqlite.prepare(`SELECT substr(charge_period_start,1,10) AS day, reported_cost, billed_cost
    FROM cost_records WHERE connection_id='c' ORDER BY charge_period_start`).all();
  assert.deepEqual(ledger.map(row => [row.day,row.reported_cost,row.billed_cost]),[...costs].map(([day,value]) => [day,value,null]));
  const spend = await loadProviderSpend(db,'openai',['c'],{now:new Date(now)});
  assert.deepEqual(spend.reportedTotals,[{currency:'USD',amount:'2'}]);
  // Yesterday is empty again. The same closed periods are still the latest readings.
  now = Date.parse('2026-12-01T01:00:00.000Z');
  await collect();
  now += 60_000;
  assert.equal(await queueBackfill(db,'c',{first:'2026-11-01',last:'2026-11-01'}),true);
  assert.equal(await enqueueConnection(env,'c'),'queued');
  const manual = jobs.shift()!;
  assert.equal(manual.historyDate,'2026-11-01');
  await runCollection(env,manual,() => new Date(now).toISOString());
  assert.equal((await getBackfill(db,'c'))?.status,'completed');
  const currentCost = await queryMetrics(db,{connectionId:'c',metricId:'openai.daily_cost',limit:1});
  assert.equal(currentCost[0]?.periodStart,midnight('2026-11-28'));
  const raw = sqlite.prepare(`SELECT metric_id, period_start, COUNT(*) AS revisions FROM observations
    WHERE connection_id='c' GROUP BY metric_id, period_start`).all();
  assert.equal(raw.length,costs.size + tokens.size);
  assert.ok(raw.every(row => row.revisions === 1),'refreshing unchanged daily buckets should preserve one observation per metric and period');
});

test('OpenAI throttling preserves earlier reports and resumes only the failed report after its deadline',async t=>{
  let now=Date.parse('2026-11-30T23:58:30Z');
  t.mock.method(Date,'now',()=>now);
  using sqlite=new DatabaseSync(':memory:');
  const db=migratedD1(sqlite);
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('c','openai','Organization','pending','2026-11-30',0)`);
  const key=createToken();
  sqlite.prepare('INSERT INTO credentials VALUES (?,?)').run('c',await encryptCredentials(key,'c',{apiKey:'fixture'}));
  const jobs:CollectionJob[]=[];
  const env={DB:db,DATA_ENCRYPTION_KEY_V1:key,COLLECT_QUEUE:{send:async(job:CollectionJob)=>{jobs.push(job);}}} as unknown as Env;
  const urls:URL[]=[];
  let denied=true;
  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL)=>{
    const url=new URL(String(input));urls.push(url);
    if(url.pathname.endsWith('/spend_alerts'))return Response.json({object:'list',has_more:false,data:[]});
    if(url.pathname.endsWith('/spend_limit'))return new Response(null,{status:404});
    if(url.pathname.endsWith('/costs')&&denied)return new Response(null,{status:429,headers:{'retry-after':'120'}});
    return Response.json(dailyReport(url));
  });
  const find=()=>sqlite.prepare("SELECT status,last_error,collection_cursor,retry_not_before,retry_count FROM connections WHERE id='c'").get()!;
  const initial=now;
  assert.equal(await enqueueConnection(env,'c'),'queued');
  await runCollection(env,jobs.shift(),() => new Date(now).toISOString());
  assert.equal(find().last_error,'rate_limited');
  assert.equal(find().retry_not_before,initial+120_000);
  assert.ok(String(find().collection_cursor).startsWith('oa1:snapshot:'));
  assert.ok((await queryMetrics(db,{connectionId:'c',metricId:'openai.daily_completion_input_tokens',limit:5})).length);
  assert.equal(await enqueueConnection(env,'c',true),'unavailable');
  const cost=urls.at(-1)!.href;
  now=initial+120_000;
  urls.length=0;denied=false;
  assert.equal(await enqueueConnection(env,'c'),'queued');
  await runCollection(env,jobs.shift(),() => new Date(now).toISOString());
  assert.deepEqual(urls.map(url=>url.href),[cost]);
  assert.deepEqual(Object.values(find()),['connected',null,null,0,0]);
});

test('repeated OpenAI cost throttles preserve the last successful receipt and let a waiting history day resume',async t=>{
  const start=Date.parse('2026-11-30T18:00:00Z');
  let now=start;
  t.mock.method(Date,'now',()=>now);
  using sql=new DatabaseSync(':memory:');
  const db=migratedD1(sql);
  sql.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('c','openai','Organization','pending','2026-11-30',0)");
  const key=createToken();
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run('c',await encryptCredentials(key,'c',{apiKey:'fixture'}));
  await queueBackfill(db,'c',{first:'2026-11-01',last:'2026-11-01'});
  const jobs:CollectionJob[]=[];
  const env={DB:db,DATA_ENCRYPTION_KEY_V1:key,COLLECT_QUEUE:{send:async(job:CollectionJob)=>{jobs.push(job);}}} as unknown as Env;
  const reads:URL[]=[];
  let throttled=true;
  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL)=>{
    const url=new URL(String(input));
    reads.push(url);
    if(url.pathname.endsWith('/spend_limit'))return new Response(null,{status:404});
    if(url.pathname.endsWith('/spend_alerts'))return Response.json({object:'list',data:[],has_more:false});
    if(url.pathname.endsWith('/costs')&&throttled)return new Response(null,{status:429,headers:{'retry-after':'7200'}});
    return Response.json(dailyReport(url));
  });
  const state=()=>sql.prepare('SELECT due_at,retry_not_before,retry_count,collection_cursor,last_collected_at FROM connections').get()!;
  const run=async()=>{
    assert.equal(await enqueueConnection(env,'c'),'queued');
    const job=jobs.shift()!;
    await runCollection(env,job,() => new Date(now).toISOString());
    return job.historyDate;
  };
  for(let attempt=1;attempt<=4;attempt++){
    assert.equal(await run(),undefined);
    assert.equal(await enqueueConnection(env,'c'),'unavailable','provider deadline applies to every report');
    now=Number(state().retry_not_before);
  }
  assert.deepEqual({
    receipt:state().last_collected_at,cursor:state().collection_cursor,
    attempts:state().retry_count,historyCanRun:Number(state().due_at)>now
  },{receipt:new Date(start).toISOString(),cursor:null,attempts:0,historyCanRun:true});
  assert.equal(await run(),'2026-11-01');
  const waiting=await getBackfill(db,'c');
  assert.equal(waiting?.status,'pending');
  assert.ok(waiting?.afterResource?.startsWith('oa1:history:2026-11-01:'));
  const costUrl=reads.at(-1)!.href;
  assert.equal(state().retry_count,1);
  now=Number(state().retry_not_before);
  reads.length=0;
  throttled=false;
  assert.equal(await run(),'2026-11-01');
  assert.deepEqual(reads.map(url=>url.href),[costUrl]);
  assert.equal((await getBackfill(db,'c'))?.status,'completed');
});

test('completed OpenAI cost receipts suppress only previously measured days and preserve the native ledger',async t => {
  using sql = new DatabaseSync(':memory:');
  const db = migratedD1(sql);
  const key = createToken();
  sql.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('c','openai','Account','connected','2026-01-01',0)");
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run('c',await encryptCredentials(key,'c',{apiKey:'fixture'}));
  const env = {DB:db,DATA_ENCRYPTION_KEY_V1:key} as Env;
  const inputTime = '2026-11-30T23:59:00.000Z';
  let amounts = new Map([['2026-10-30','3'],['2026-11-12','5'],['2026-11-13','2']]);
  let currency = 'usd';
  let failure = false;
  let onCostRead: (() => void) | undefined;
  t.mock.method(globalThis,'fetch',async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/spend_limit')) return new Response(null,{status:404});
    if (url.pathname.endsWith('/spend_alerts')) return Response.json({object:'list',data:[],has_more:false});
    const report = dailyReport(url);
    if (url.pathname.endsWith('/costs')) {
      onCostRead?.();
      if (failure) return new Response(null,{status:429,headers:{'retry-after':'120'}});
      for (const bucket of report.data) {
        const value = amounts.get(new Date(bucket.start_time * 1000).toISOString().slice(0,10));
        bucket.results = value === undefined ? [] : [{object:'organization.costs.result',amount:{currency,value}}];
      }
    }
    return Response.json(report);
  });
  async function collect(receivedAt: string, historyDate?: string) {
    const lease = crypto.randomUUID();
    sql.prepare("UPDATE connections SET lease_token=?, lease_until=?, processing_until=NULL, collection_cursor=NULL, retry_count=0 WHERE id='c'")
      .run(lease,Date.now()+60_000);
    if (historyDate) await queueBackfill(db,'c',{first:historyDate,last:historyDate});
    await runCollection(env,{connectionId:'c',generation:0,leaseToken:lease,observedAt:inputTime,historyDate},() => receivedAt);
  }
  const absences = () => sql.prepare('SELECT charge_day,observed_at FROM openai_daily_cost_absences ORDER BY charge_day')
    .all().map(row => Object.values(row));
  const read = () => sql.prepare(`SELECT substr(charge_period_start,1,10),billing_currency,reported_cost,observed_at FROM cost_records
    WHERE connection_id='c' ORDER BY charge_period_start,billing_currency`).all().map(row => Object.values(row));

  const first = '2026-12-01T00:01:00.000Z';
  await collect(first);
  assert.deepEqual(read(),[['2026-10-30','USD','3',first],['2026-11-12','USD','5',first],['2026-11-13','USD','2',first]]);
  assert.deepEqual([...new Set(sql.prepare("SELECT observed_at FROM observations WHERE metric_id='openai.daily_cost'").all().map(r=>r.observed_at))],[first]);
  assert.deepEqual(absences(),[]);

  amounts = new Map([['2026-11-13','0']]);
  currency = 'eur';
  failure = true;
  await collect('2026-12-01T01:00:00.000Z');
  assert.deepEqual(absences(),[]);
  failure = false;
  const missing = '2026-12-01T02:00:00.000Z';
  await collect(missing,'2026-11-12');
  assert.deepEqual(absences(),[['2026-11-12',missing]],'a historical receipt covers just its requested day');
  assert.deepEqual(read()[1],['2026-11-12','USD','5',first]);

  const replaced = '2026-12-01T03:00:00.000Z';
  await collect(replaced);
  assert.deepEqual(absences(),[['2026-10-30',replaced],['2026-11-12',missing]],'repeated omissions do not rewrite an already absent day');
  assert.deepEqual(read().slice(2),[['2026-11-13','EUR','0',replaced],['2026-11-13','USD','2',first]]);

  const restored = '2026-12-01T04:00:00.000Z';
  amounts.set('2026-11-12','-1.123456789012345678');
  await collect(restored,'2026-11-12');
  assert.deepEqual(read()[1],['2026-11-12','EUR','-1.123456789012345678',restored]);
  assert.deepEqual(absences(),[['2026-10-30',replaced],['2026-11-12',missing]]);

  // The same key and timestamp cannot store two amounts in the original ledger.
  amounts.set('2026-11-12','6');
  await collect(restored,'2026-11-12');
  assert.deepEqual(absences(),[['2026-10-30',replaced],['2026-11-12',restored]]);

  const later = '2026-12-01T05:00:00.000Z';
  amounts.clear();
  onCostRead = () => sql.exec("UPDATE connections SET lease_token='replacement' WHERE id='c'");
  await collect(later);
  assert.deepEqual(absences(),[['2026-10-30',replaced],['2026-11-12',restored]]);
  onCostRead = () => sql.exec("UPDATE connection_backfills SET status='canceled' WHERE connection_id='c'");
  await collect(later,'2026-11-13');
  assert.deepEqual(absences(),[['2026-10-30',replaced],['2026-11-12',restored]]);
  onCostRead = () => sql.exec("UPDATE connections SET status='paused' WHERE id='c'");
  await collect(later);
  assert.deepEqual(absences(),[['2026-10-30',replaced],['2026-11-12',restored]]);
  onCostRead = () => sql.exec("UPDATE connections SET generation=generation+1 WHERE id='c'");
  await collect(later);
  assert.deepEqual(absences(),[['2026-10-30',replaced],['2026-11-12',restored]]);
});

test('absence lookup validates coverage bounds and uses per-day indexes for complete reports',() => {
  using sql = new DatabaseSync(':memory:');
  const db = migratedD1(sql);
  const receivedAt = '2026-12-01T01:00:00.000Z';
  const job = {connectionId:'c',generation:0,leaseToken:'lease',observedAt:receivedAt};
  const writes = (start: string, end: string, historyDate?: string) => openaiCostAbsenceWrites(db,{...job,historyDate},
    {observations:[],completedDailyCostWindow:{start,end}},[],receivedAt);
  for (const [start,end,historyDate] of [
    ['2026-10-30','2026-12-01'], ['2026-10-32','2026-11-10'], ['2026-11-01','2026-11-01'],
    ['2026-11-01','2026-10-31'], ['2026-11-30','2026-12-02'], ['2026-11-01','2026-11-03','2026-11-01'],
    ['2026-11-01','2026-11-02','2026-11-02']
  ]) assert.equal(writes(start!,end!,historyDate).length,0);
  const [lookup] = writes('2026-10-31','2026-12-01');
  const plan = (lookup as unknown as {explain(): string[]}).explain().join('\n');
  assert.match(plan,/SEARCH r(?: EXISTS)? USING INDEX cost_records_openai_charge_days \(connection_id=\? AND charge_period_start=\? AND observed_at>\? AND observed_at<\?\)/);
  assert.match(plan,/SEARCH a USING PRIMARY KEY \(connection_id=\? AND charge_day=\?\)/);
});

test('OpenAI daily cost review waits 24 hours and keeps exact, separate native-currency baselines',async()=>{
  const now = new Date('2026-12-04T12:00:00.000Z');
  assert.equal(openAICostAnomalyDate(undefined,now),'2026-12-02');
  assert.equal(openAICostAnomalyDate('2026-12-03',now),null);
  assert.equal(openAICostAnomalyDate('2026-11-31',now),null);
  assert.equal(openAICostAnomalyDate('2026-11-29',new Date(NaN)),null);
  using sql = new DatabaseSync(':memory:');
  const db = migratedD1(sql);
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('c','openai','Primary organization','connected','2026-11-30',0),
    ('other','openai','Other organization','connected','2026-11-30',0)`);
  const insert = sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES(?,?,'openai/1','provider_api',?,?,?, ?,?,'openai.daily_cost','daily','account','complete',?)`);
  function seed(day:string, amount:string, currency='USD', at='2026-12-04T00:00:00.000Z', connection='c', tag='initial') {
    const end = new Date(Date.parse(day)+86_400_000).toISOString();
    insert.run(connection,day+currency+tag,openaiOrganizationCostRef,currency,midnight(day),end,amount,at);
  }
  for (let day = 23;day <= 30;day++) seed('2026-11-'+day,day===23?'-5':'2.000000000000000001');
  seed('2026-11-22','0','EUR');
  seed('2026-12-01','99','USD','2026-12-02T23:59:59.999Z');
  seed('2026-12-02','9.000000000000000002');
  seed('2026-12-02','12345','USD',now.toISOString(),'other');
  assert.equal((await loadOpenAICostAnomalies(db,now)).state,'ambiguous_scope');
  const review = (date?:string) => loadOpenAICostAnomalies(db,now,{connectionId:'c',date});
  const report = await review();
  assert.equal(report.connection?.label,'Primary organization');
  const [eur,usd] = report.series;
  assert.deepEqual([eur?.assessment.currency,eur?.receiptState,eur?.readings[0]?.amount],['EUR','unavailable','0']);
  assert.deepEqual([usd?.receiptState,usd?.assessment.kind,usd?.assessment.expected,usd?.assessment.delta,usd?.assessment.baseline.usableDays],
    ['available','spike','2.000000000000000001','7.000000000000000001',7]);
  assert.ok(!usd?.readings.some(({date})=>date==='2026-12-01'));
  assert.equal((await review('2026-12-01')).series.find(row=>row.assessment.currency==='USD')?.receiptState,'early');
  const adjustment = await review('2026-11-23');
  assert.equal(adjustment.series.find(row=>row.assessment.currency==='USD')?.receiptState,'adjustment');

  seed('2026-12-02','0','USD','2026-12-04T05:00:00.000Z','c','revision');
  const revised = (await review()).series.find(row=>row.assessment.currency==='USD');
  assert.equal(revised?.assessment.observed,'0');
  assert.equal(revised?.assessment.kind,'normal');
  sql.prepare('INSERT INTO openai_daily_cost_absences(connection_id,charge_day,observed_at) VALUES(?,?,?)')
    .run('c','2026-12-02','2026-12-04T07:00:00.000Z');
  const withdrawn = (await review()).series.find(row=>row.assessment.currency==='USD');
  assert.equal(withdrawn?.receiptState,'unavailable');
  assert.equal(withdrawn?.assessment.observed,null);
});
