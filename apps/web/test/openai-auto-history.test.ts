import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { enqueueConnection, runCollection, type CollectionJob } from '../src/lib/server/collector.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { getBackfill, queueBackfill } from '../src/lib/server/history.ts';
import { loadDashboardSeries, loadProviderDashboardResources } from '../src/lib/server/provider-dashboard.ts';
import { loadProviderSpend } from '../src/lib/server/provider-spend.ts';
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
    await runCollection(env,job);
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
  await runCollection(env,manual);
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
  await runCollection(env,jobs.shift());
  assert.equal(find().last_error,'rate_limited');
  assert.equal(find().retry_not_before,initial+120_000);
  assert.ok(String(find().collection_cursor).startsWith('oa1:snapshot:'));
  assert.ok((await queryMetrics(db,{connectionId:'c',metricId:'openai.daily_completion_input_tokens',limit:5})).length);
  assert.equal(await enqueueConnection(env,'c',true),'unavailable');
  const cost=urls.at(-1)!.href;
  now=initial+120_000;
  urls.length=0;denied=false;
  assert.equal(await enqueueConnection(env,'c'),'queued');
  await runCollection(env,jobs.shift());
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
    await runCollection(env,job);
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
