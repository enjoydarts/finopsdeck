import { deepEqual, equal } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import type { NeonComputeQuote } from '../src/lib/server/neon-compute-quote.ts';
import { loadNeonComputeCycleBoundary, loadNeonTransferCycleBoundary } from '../src/lib/server/neon-compute-cycle-boundary.ts';
import { loadNeonTransferForecast } from '../src/lib/server/neon-transfer-forecast.ts';
import { neonFreeComputeWrites } from '../src/lib/server/neon-free-compute-store.ts';
import { neonTransferQuote } from '../src/lib/server/neon-transfer-quote.ts';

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
    '0142_neon_free_compute.sql','0144_neon_organization_compute.sql','0146_neon_organization_transfer.sql',
    '0147_neon_free_plan_attestation.sql']) {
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
    all:async()=>({results:sql.prepare(query).all(...args)}),first:async()=>sql.prepare(query).get(...args) ?? null,
    run:async()=>sql.prepare(query).run(...args)
  })})} as unknown as D1Database;
  return {sql,db,read:(q=quote,at=now)=>loadNeonComputeCycleBoundary(db,'one',q,at),[Symbol.dispose]:()=>sql.close()};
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

function transferFixture() {
  const f = fixture();
  const ids = ['alpha','beta'];
  const daily = Array.from({length:11},(_,i)=>({
    date:new Date(Date.parse(periodStart) + i*86_400_000).toISOString().slice(0,10),cuSeconds:null,storage:{},
    transfer:{publicBytes:'0',privateBytes:null}
  }));
  const projects = ids.map(id=>({id,daily}));
  const quote = neonTransferQuote({state:'ready',plan:'launch',periodStart,periodEnd:null,projects},
    {start:'2026-11-25',end:'2026-12-06'},stamp('10:30'))!;
  f.sql.prepare("INSERT INTO neon_organization_transfer_quotes VALUES ('one',3,?,?)").run(stamp('10:28'),JSON.stringify(quote));
  f.sql.exec(`INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,
    completeness,observed_at,period_start,period_end,reset_at)
    SELECT connection_id,resource_id,'neon.billing_period_data_transfer_bytes',kind,'999999999999999999999','bytes',
      source,quality,coverage,completeness,observed_at,period_start,period_end,reset_at FROM metric_current`);
  return {...f,quote,readTransfer:(selected=quote)=>loadNeonTransferCycleBoundary(f.db,'one',selected,now)};
}

test('transfer boundary uses native transfer dates independently of compute and the snapshot byte count',async()=>{
  using f = transferFixture();
  f.sql.exec("DELETE FROM neon_organization_compute_quotes; DELETE FROM metric_current WHERE unit='compute_unit_seconds'");
  deepEqual(await f.readTransfer(),{periodStart,periodEnd,evidenceAt:stamp('11:04')});
});

test('a compute snapshot cannot substitute for missing, mismatched, stale or incorrectly scoped transfer evidence',async()=>{
  for (const change of [
    "DELETE FROM metric_current WHERE unit='bytes' AND resource_id='project/alpha'",
    "UPDATE metric_current SET source='fixture' WHERE unit='bytes'",
    "UPDATE metric_current SET unit='count' WHERE unit='bytes'",
    "UPDATE metric_current SET period_start='2026-11-26T00:00:00.000Z' WHERE unit='bytes'",
    "UPDATE metric_current SET reset_at=NULL WHERE unit='bytes'",
    "UPDATE metric_current SET observed_at='2026-12-06T08:00:00.000Z' WHERE unit='bytes'",
    "UPDATE connections SET collection_cursor='inventory:partial'","DELETE FROM credentials",
    "UPDATE connections SET generation=4","UPDATE connections SET status='paused'",
    "UPDATE collection_resources SET resource_id='project/replaced' WHERE resource_id='project/alpha'",
    "UPDATE neon_organization_transfer_quotes SET quote=json_set(quote,'$.plan','scale')",
    "DELETE FROM neon_organization_transfer_quotes"
  ]) {
    using f = transferFixture();
    f.sql.exec(change);
    equal(await f.readTransfer(),null,change);
  }
});

test('loader derives a forecast for a current receipt, withholds legacy daily history and drops rotated receipts',async()=>{
  using f = transferFixture();
  const live = await loadNeonTransferForecast(f.db,'one',now);
  equal(live.forecast?.state,'ready');
  deepEqual(live.forecast.projectedOverage,{amount:'0',currency:'USD'});
  equal(live.backtest,null);
  f.sql.exec(`UPDATE neon_organization_transfer_quotes SET quote=json_remove(quote,
    '$.projects[0].publicDailyBytes','$.projects[1].publicDailyBytes')`);
  const legacy = await loadNeonTransferForecast(f.db,'one',now);
  deepEqual(legacy,{forecast:{state:'unavailable',reason:'incomplete_history'},backtest:null});
  f.sql.exec('UPDATE connections SET generation=4');
  deepEqual(await loadNeonTransferForecast(f.db,'one',now),{forecast:null,backtest:null});
});

test('a complete closed receipt can be backtested after project inventory has gone away',async()=>{
  using f = transferFixture();
  const daily = Array.from({length:30},(_,i)=>({date:'2026-11-' + String(i+1).padStart(2,'0'),cuSeconds:null,storage:{},
    transfer:{publicBytes:'1',privateBytes:null}}));
  const quote = neonTransferQuote({state:'ready',plan:'launch',periodStart:'2026-11-01T00:00:00.000Z',
    periodEnd:'2026-12-01T00:00:00.000Z',projects:[{id:'old-project',daily}]},{start:'2026-11-01',end:'2026-12-01'},stamp('10:30'))!;
  f.sql.prepare('UPDATE neon_organization_transfer_quotes SET quote=?').run(JSON.stringify(quote));
  f.sql.exec('DROP TABLE collection_resources');
  const result = await loadNeonTransferForecast(f.db,'one',now);
  equal(result.forecast,null);
  equal(result.backtest !== null,true);
});

test('a current Free or unconfirmed scan at or after the paid review invalidates only this generation’s transfer boundary',async()=>{
  using f = transferFixture();
  const native = {periodStart,periodEnd,evidenceAt:stamp('11:04')};
  const save = f.sql.prepare("INSERT OR REPLACE INTO neon_free_compute_plans (connection_id,generation,scan_started_at,plan) VALUES ('one',?,?,?)");
  for (const [generation,scan,plan,expected] of [
    [3,'10:27','free',native],[2,'11:00','free',native],[3,'11:00','other',native],[3,'11:00','unconfirmed',null],
    [3,'10:28','free',null],[3,'11:00','free',null]
  ] as const) {
    save.run(generation,stamp(scan),plan);
    deepEqual(await f.readTransfer(),expected);
  }
  deepEqual(await f.read(),native);
});

test('Free plan confirmation permanently invalidates older paid receipts for the same connection generation',async()=>{
  using f = transferFixture();
  f.sql.exec("UPDATE connections SET lease_token='token',lease_until=4102444800000");
  const scan = async (generation:number,clock:string,plan:'free'|'other'|'unconfirmed')=>{
    const at = stamp(clock);
    const job = {connectionId:'one',leaseToken:'token',generation,observedAt:at};
    for (const write of neonFreeComputeWrites(f.db,job,at,{neonFreeComputePlan:plan})) await write.run();
  };
  const native = {periodStart,periodEnd,evidenceAt:stamp('11:04')};
  await scan(3,'10:31','free');
  equal(await f.readTransfer(),null);
  await scan(3,'10:32','unconfirmed');
  equal(await f.readTransfer(),null);
  await scan(3,'10:33','other');
  equal(await f.readTransfer(),null);

  const next = {...f.quote,observedAt:stamp('10:35')};
  f.sql.prepare('UPDATE neon_organization_transfer_quotes SET requested_at=?,quote=?').run(stamp('10:34'),JSON.stringify(next));
  deepEqual(await f.readTransfer(next),native);

  f.sql.exec('UPDATE connections SET generation=4');
  f.sql.prepare('UPDATE neon_organization_transfer_quotes SET generation=4,requested_at=?,quote=?').run(stamp('10:28'),JSON.stringify(f.quote));
  await scan(4,'10:40','other');
  deepEqual(await f.readTransfer(),native);
});
