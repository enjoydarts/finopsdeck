import { deepEqual, equal } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import type { NeonComputeQuote } from '../src/lib/server/neon-compute-quote.ts';
import { loadNeonComputeCycleBoundary } from '../src/lib/server/neon-compute-cycle-boundary.ts';

const stamp = (clock:string) => '2026-12-06T' + clock + ':00.000Z';
const periodStart = '2026-11-25T00:00:00.000Z';
const periodEnd = '2026-12-25T00:00:00.000Z';
const now = new Date(stamp('12:00'));

function quoteFor(ids:string[]):NeonComputeQuote {
  const usd = (amount:string) => ({amount,currency:'USD' as const});
  return {
    method:'neon_compute_public_list_price',start:'2026-12-05',end:'2026-12-06',periodStart,periodEnd:null,
    plan:'launch',observedAt:stamp('10:30'),
    rate:{...usd('0.106'),effectiveDate:'2025-11-03',sourceUrl:'https://neon.com/blog/major-compute-price-reduction-on-neon'},
    total:{projectCount:ids.length,cuSeconds:'0',estimatedCost:usd('0')},
    daily:[{date:'2026-12-05',cuSeconds:'0',estimatedCost:usd('0')}],
    projects:ids.map(id=>({id,cuSeconds:'0',estimatedCost:usd('0')}))
  };
}

function fixture(quote=quoteFor(['alpha','beta'])) {
  const sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial.sql','0013_collection_inventory.sql','0140_neon_compute_quotes.sql','0141_neon_compute_cycle_issues.sql',
    '0144_neon_organization_compute.sql']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name,import.meta.url),'utf8'));
  }
  sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at,generation,resource_inventory_at) VALUES ('one','neon','Neon','connected',?,0,3,?)")
    .run(periodStart,stamp('11:01'));
  sql.exec("INSERT INTO credentials VALUES ('one','sealed')");
  sql.prepare("INSERT INTO neon_organization_compute_quotes (connection_id,generation,requested_at,quote,cycle_eligible) VALUES ('one',3,?,?,1)").run(stamp('10:28'),JSON.stringify(quote));
  const root = sql.prepare("INSERT INTO collection_resources VALUES ('one',?,'name',?)");
  const metric = sql.prepare(`INSERT INTO metric_current
    (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at,period_start,period_end,reset_at)
    VALUES ('one',?,'neon.billing_period_compute_unit_seconds','period_total','999999','compute_unit_seconds','api','actual','resource','complete',?,?,?,?)`);
  for (const id of new Set(quote.projects.map(project=>project.id))) {
    root.run('project/'+id,id==='alpha' ? stamp('10:58') : stamp('11:01'));
    metric.run('project/'+id,id==='alpha' ? stamp('11:04') : stamp('11:05'),periodStart,periodEnd,periodEnd);
  }
  const db = {prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({
    all:async()=>({results:sql.prepare(query).all(...args)})
  })})} as unknown as D1Database;
  return {sql,read:(q=quote,at=now)=>loadNeonComputeCycleBoundary(db,'one',q,at),[Symbol.dispose]:()=>sql.close()};
}

test('a completed multi-page inventory and every current project detail agree on the open quote’s native reset',async()=>{
  using f = fixture();
  f.sql.exec("UPDATE connections SET collection_cursor='project/beta'");
  deepEqual(await f.read(),{periodStart,periodEnd,evidenceAt:stamp('11:04')});
});

test('withholds a boundary when the saved quote, credential generation or active connection changes',async()=>{
  for (const change of [
    "UPDATE connections SET generation=4","DELETE FROM credentials","UPDATE connections SET status='paused'",
    "UPDATE connections SET provider_id='fixture'","DELETE FROM neon_organization_compute_quotes","UPDATE neon_organization_compute_quotes SET cycle_eligible=0",
    "UPDATE neon_organization_compute_quotes SET quote=json_set(quote,'$.plan','scale')"
  ]) {
    using f = fixture();
    f.sql.exec(change);
    equal(await f.read(),null,change);
  }
});

test('partial, pre-quote, stale, future and mismatched inventories cannot attest a boundary',async()=>{
  for (const change of [
    "UPDATE connections SET collection_cursor='inventory:next'",
    "UPDATE connections SET resource_inventory_at=NULL",
    "UPDATE collection_resources SET seen_at='2026-12-06T10:29:59.999Z' WHERE resource_id='project/alpha'",
    "UPDATE collection_resources SET seen_at='2026-12-06T11:02:00.000Z' WHERE resource_id='project/alpha'",
    "UPDATE connections SET resource_inventory_at='2026-12-06T12:00:00.001Z'",
    "DELETE FROM collection_resources WHERE resource_id='project/beta'",
    "UPDATE collection_resources SET resource_id='project/delta' WHERE resource_id='project/beta'",
    "INSERT INTO collection_resources VALUES ('one','project/extra','Extra','2026-12-06T10:59:00.000Z')"
  ]) {
    using f = fixture();
    f.sql.exec(change);
    equal(await f.read(),null,change);
  }
  using f = fixture({...quoteFor(['alpha','beta']),observedAt:stamp('08:00')});
  f.sql.prepare("UPDATE collection_resources SET seen_at=? WHERE resource_id='project/alpha'").run(stamp('09:59'));
  equal(await f.read(),null);
});

test('missing, stale, unverified or conflicting project detail withholds the organization boundary',async()=>{
  for (const change of [
    "period_start=NULL","period_start='2026-11-25T00:00:00.001Z'","period_end=NULL","reset_at=NULL",
    "period_end='2026-12-24T00:00:00.000Z',reset_at='2026-12-24T00:00:00.000Z'",
    "reset_at='2026-12-26T00:00:00.000Z'","source='fixture'","coverage='account'","quality='unavailable'",
    "kind='gauge'","unit='seconds'","completeness='partial'","currency='USD'","metric_id='neon.compute_unit_seconds'",
    "observed_at='2026-12-06T10:29:59.999Z'","observed_at='2026-12-06T11:00:59.999Z'",
    "observed_at='2026-12-06T12:00:00.001Z'"
  ]) {
    using f = fixture();
    f.sql.exec("UPDATE metric_current SET "+change+" WHERE resource_id='project/beta'");
    equal(await f.read(),null,change);
  }
  using f = fixture();
  f.sql.prepare("UPDATE metric_current SET period_end=?,reset_at=?").run(now.toISOString(),now.toISOString());
  equal(await f.read(),null);
});

test('rejects a closed quote, duplicate projects, an empty set and more than fifty projects',async()=>{
  for (const quote of [
    {...quoteFor(['alpha','beta']),periodEnd},quoteFor(['alpha','alpha']),quoteFor([]),
    quoteFor(Array.from({length:51},(_,index)=>'p'+index))
  ]) {
    using f = fixture(quote);
    equal(await f.read(),null);
  }
  using f = fixture(quoteFor(Array.from({length:50},(_,index)=>'p'+index)));
  deepEqual(await f.read(),{periodStart,periodEnd,evidenceAt:stamp('11:05')});
});
