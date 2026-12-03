import assert from 'node:assert/strict';
import { readFileSync,readdirSync } from 'node:fs';
import { DatabaseSync,type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadUpstashIdleReview } from '../src/lib/server/upstash-idle-review.ts';

const now = new Date('2026-12-03T17:00:00.000Z');
const dayLength = 86_400_000;
const end = '2026-12-03T00:00:00.000Z';
const days = Array.from({length:7},(_,i)=>new Date(Date.parse(end)-(7-i)*dayLength).toISOString());
const resourceId = 'vector/index/e9000000-0000-4000-8000-000000000088';
const monthly = 'upstash.vector_resource_monthly_reported_cost';
const received = (date:string,hour=10) => new Date(Date.parse(date)+dayLength+hour*3_600_000).toISOString();
const latest = received(days.at(-1)!);
const measures = ['daily_queries','daily_updates','daily_reranks'];

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const prepare = (query:string,args:SQLInputValue[] = []) => ({
    bind:(...values:SQLInputValue[])=>prepare(query,values),
    all:async()=>({results:sql.prepare(query).all(...args)})
  });
  const db = {prepare} as unknown as D1Database;
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('upstash-fixture','upstash','fixture','connected',?,0)`).run(latest);
  sql.prepare(`INSERT INTO collection_resources(connection_id,resource_id,name,seen_at)
    VALUES ('upstash-fixture',?,'Fixture index',?)`).run(resourceId,latest);
  sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,unit,value,currency,
    source,quality,coverage,completeness,observed_at)
    VALUES ('upstash-fixture',?,?,'cost','money','2.000000000000000001','USD','api','actual','resource','complete',?)`)
    .run(resourceId,monthly,latest);
  const activity = sql.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,unit,value,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('upstash-fixture',?,?,'period_total','requests',?,'','api','actual','resource','complete',?,?,?)`);
  for(const start of days) for(const metric of measures) {
    activity.run(resourceId,'upstash.vector_resource_'+metric,'0',received(start),start,
      new Date(Date.parse(start)+dayLength).toISOString());
  }
  return {sql,db,activity,[Symbol.dispose]:()=>sql.close()};
}

test('Upstash review finds a paid index only from seven complete matching zero days',async()=>{
  using f = fixture();
  const read = () => loadUpstashIdleReview(f.db,'upstash-fixture',now);
  assert.deepEqual((await read()).candidates,[{
    resourceId,name:'Fixture index',service:'vector',amount:'2.000000000000000001',observedAt:latest
  }]);
  assert.deepEqual((await loadUpstashIdleReview(f.db,'other-account',now)).candidates,[]);
  f.sql.prepare(`UPDATE observations SET value='1' WHERE metric_id='upstash.vector_resource_daily_reranks'
    AND period_start=?`).run(days[0]!);
  assert.deepEqual((await read()).candidates,[]);
});

test('A partial current update or a newer cost-only snapshot withholds the Upstash candidate',async()=>{
  using f = fixture();
  const read = () => loadUpstashIdleReview(f.db,'upstash-fixture',now);
  f.activity.run(resourceId,'upstash.vector_resource_daily_queries','0',received(days[0]!,11),days[0]!,
    new Date(Date.parse(days[0]!)+dayLength).toISOString());
  assert.deepEqual((await read()).candidates,[]);
  f.sql.prepare('DELETE FROM observations WHERE observed_at=?').run(received(days[0]!,11));
  f.sql.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,unit,value,currency,
    source,quality,coverage,completeness,observed_at)
    VALUES ('upstash-fixture',?,?,'cost','money','2','USD','api','actual','resource','complete',?)`)
    .run(resourceId,monthly,received(days[0]!,11));
  assert.deepEqual((await read()).candidates,[]);
});

test('Upstash review withholds stale cost evidence and an inventory above its read budget',async()=>{
  using f = fixture();
  const read = () => loadUpstashIdleReview(f.db,'upstash-fixture',now);
  f.sql.prepare('UPDATE metric_current SET observed_at=?').run('2026-12-02T16:59:59.999Z');
  assert.deepEqual((await read()).candidates,[]);
  f.sql.prepare('UPDATE metric_current SET observed_at=?').run(latest);
  const sql = f.sql.prepare(`INSERT INTO collection_resources(connection_id,resource_id,name,seen_at)
    VALUES ('upstash-fixture',?,'Another index',?)`);
  const cost = f.sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,unit,value,currency,
    source,quality,coverage,completeness,observed_at)
    VALUES ('upstash-fixture',?,?,'cost','money','1','USD','api','actual','resource','complete',?)`);
  for(let i=1;i<=32;i++) {
    const id = 'vector/index/e9000000-0000-4000-8000-'+String(i).padStart(12,'0');
    sql.run(id,latest);
    cost.run(id,monthly,latest);
  }
  assert.deepEqual(await read(),{from:'2026-11-26',to:'2026-12-02',state:'too_many',candidates:[]});
});
