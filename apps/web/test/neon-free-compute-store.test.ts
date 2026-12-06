import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import {
  loadNeonFreeComputeEvidence, neonFreeComputeWrites, readNeonFreePlanForScan
} from '../src/lib/server/neon-free-compute-store.ts';

const day = (n:number,hour=10) => `2026-12-${String(n).padStart(2,'0')}T${hour}:00:00.000Z`;
const project = 'project/blue';
const reading = (usedCuSeconds:string) => ({
  subscription:'free_v3' as const, periodStart:'2026-12-01T00:00:00.000Z', periodEnd:'2027-01-01T00:00:00.000Z',
  usedCuSeconds,configuredLimitCuSeconds:null as string|null
});
type Reading = NonNullable<NonNullable<Parameters<typeof neonFreeComputeWrites>[3]['neonFreeComputeProjects']>[number]['reading']>;

const planHistoryMigration = new URL('../../../packages/db/migrations/0147_neon_free_plan_attestation.sql',import.meta.url);

function fixture(migratePlanHistory=true) {
  const sql = new DatabaseSync(':memory:');
  for (const file of ['0001_initial','0013_collection_inventory','0142_neon_free_compute']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+file+'.sql',import.meta.url),'utf8'));
  }
  if (migratePlanHistory) sql.exec(readFileSync(planHistoryMigration,'utf8'));
  sql.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,lease_until)
      VALUES ('one','neon','Neon','connected','2026-12-01',0,'active',4102444800000);
    INSERT INTO credentials VALUES ('one','encrypted');`);
  const db = {prepare(query:string) {
    const statement = sql.prepare(query);
    return {bind(...args:SQLInputValue[]) {
      return {first:()=>statement.get(...args) ?? null,all:()=>({results:statement.all(...args)}),run:()=>statement.run(...args)};
    }};
  }} as unknown as D1Database;
  const job = {connectionId:'one',generation:0,leaseToken:'active',observedAt:day(1)};
  let scan = day(1);
  function inventory(stamp:string,plan:'other'|'free'|'unconfirmed'='free') {
    scan = stamp;
    sql.prepare("UPDATE connections SET resource_inventory_at=? WHERE id='one'").run(stamp);
    sql.prepare('UPDATE collection_resources SET seen_at=?').run(stamp);
    for (const write of neonFreeComputeWrites(db,{...job,observedAt:stamp},scan,{neonFreeComputePlan:plan})) write.run();
  }
  function add(id:string,name:string) {
    sql.prepare('INSERT INTO collection_resources VALUES (?,?,?,?)').run('one',id,name,scan);
  }
  function record(value:Reading|null,observedAt:string,id=project,scanStart=scan,leaseToken='active') {
    for(const write of neonFreeComputeWrites(db,{...job,leaseToken,observedAt},scanStart,{
      neonFreeComputeProjects:[{resourceId:id,observedAt,reading:value}]
    })) write.run();
  }
  return {sql,db,job,inventory,add,record,
    read:(stamp:string,page=1,limit=50)=>loadNeonFreeComputeEvidence(db,'one',new Date(stamp),page,limit),
    [Symbol.dispose](){sql.close();}};
}

test('Free project receipts require a matching plan, generation, organization inventory and active lease',async()=>{
  using f=fixture();
  f.add(project,'Blue');
  f.inventory(day(1),'other');
  f.record(reading('90'),day(1,11));
  assert.equal(await readNeonFreePlanForScan(f.db,'one',day(1)),'other');
  assert.deepEqual((await f.read(day(1,11))).rows,[]);
  f.inventory(day(2));
  f.record(reading('90'),day(2,11),project,day(1));
  f.record(reading('90'),day(2,11),project,day(2),'replaced');
  f.record(reading('90'),day(2,11),'project/unknown');
  assert.equal((await f.read(day(2,11))).rows[0]?.receipt,null);
  f.record(reading('0'),day(2,11));
  assert.equal((await f.read(day(2,11))).rows[0]?.receipt?.usedCuSeconds,'0');
  f.sql.exec("UPDATE connections SET generation=1");
  assert.equal(await readNeonFreePlanForScan(f.db,'one',day(2)),'unconfirmed');
  assert.equal((await f.read(day(2,11))).inventoryComplete,false);
});

test('retains the last eight UTC days, including large exact integers and same-day replacements',async()=>{
  using f=fixture();
  f.add(project,'Blue');
  for (let n=1;n<=10;n++) {
    f.inventory(day(n));
    f.record(reading('9007199254740993'+String(n+10)+'0'),day(n));
    f.record(reading('9007199254740993'+String(n+10)+'1'),day(n,11));
    f.record(reading('0'),day(n));
  }
  const row = (await f.read(day(10,11))).rows[0]!;
  assert.deepEqual(row.samples,Array.from({length:8},(_,i)=>({
    observedAt:day(i+3,11),usedCuSeconds:'9007199254740993'+String(i+13)+'1'
  })));
  assert.deepEqual(row.receipt,{...reading('9007199254740993201'),observedAt:day(10,11)});
  f.record(reading('9007199254740993200'),day(10,12));
  assert.deepEqual((await f.read(day(10,12))).rows[0]?.samples,[
    {observedAt:day(10,12),usedCuSeconds:'9007199254740993200'}
  ]);
});

test('period, project plan, configured cap, withdrawal and organization plan transitions invalidate history',async()=>{
  for (const update of [
    {periodStart:'2026-12-01T01:00:00.000Z'},
    {periodEnd:'2026-12-31T00:00:00.000Z'}, {subscription:'free_v2' as const}, {configuredLimitCuSeconds:'0'}
  ]) {
    using f=fixture();
    f.add(project,'Blue'); f.inventory(day(2)); f.record(reading('1'),day(2));
    f.inventory(day(3)); f.record({...reading('2'),...update},day(3));
    assert.deepEqual((await f.read(day(3))).rows[0]?.samples,[{observedAt:day(3),usedCuSeconds:'2'}]);
    f.record(null,day(3,11)); f.record(reading('10'),day(3));
    assert.deepEqual((await f.read(day(3,11))).rows[0],{resourceId:project,name:'Blue',receipt:null,samples:[]});
    f.inventory(day(4)); f.record(reading('3'),day(4));
    for (const [n,plan] of [[5,'unconfirmed'],[7,'other']] as const) {
      f.inventory(day(n),plan); f.inventory(day(n+1)); f.record(reading('4'),day(n+1));
      assert.deepEqual((await f.read(day(n+1))).rows[0]?.samples,[{observedAt:day(n+1),usedCuSeconds:'4'}]);
    }
  }
});

test('pages the completed inventory deterministically, withholds stale or partial scope and cascades retirements',async()=>{
  using f=fixture();
  f.inventory(day(2));
  for(const [id,name] of [[project,'Blue'],['project/a','alpha'],['project/b','Alpha']] as const) f.add(id,name);
  f.record(reading('12'),day(2));
  assert.equal((await f.read(day(2))).total,3);
  const first = await f.read(day(2),1,2);
  assert.deepEqual(first.rows.map(r=>r.resourceId),['project/a','project/b']);
  assert.equal(first.hasNext,true);
  assert.deepEqual(first.rows.map(r=>r.receipt),[null,null]);
  assert.equal((await f.read(day(2),2,2)).rows[0]?.receipt?.usedCuSeconds,'12');
  assert.equal((await f.read(day(2),2,2)).hasNext,false);
  assert.equal((await f.read(day(2,13))).inventoryComplete,false);
  assert.equal((await f.read(day(2,13))).plan,'unconfirmed');
  f.sql.exec("UPDATE connections SET collection_cursor='project/'");
  assert.deepEqual((await f.read(day(2))).rows,[]);
  f.sql.exec("UPDATE connections SET collection_cursor=NULL");
  f.sql.prepare('UPDATE collection_resources SET seen_at=? WHERE resource_id=?').run(day(2,11),'project/a');
  assert.equal((await f.read(day(2,11))).inventoryComplete,false);
  f.inventory(day(3));
  assert.equal((await f.read(day(3))).rows.find(r=>r.resourceId===project)?.receipt,null);
  f.sql.prepare('DELETE FROM collection_resources WHERE resource_id=?').run(project);
  f.add(project,'Blue'); f.record(reading('13'),day(3));
  assert.equal((await f.read(day(3))).rows.find(r=>r.resourceId===project)?.samples.length,1);
  f.sql.exec("DELETE FROM credentials");
  assert.equal((await f.read(day(3))).inventoryComplete,false);
});

test('retains exact native bounds and withdraws a malformed counter or cap',async()=>{
  using f=fixture(); f.add(project,'Blue'); f.inventory(day(1));
  const end = '2026-12-01T11:00:00.000000001Z';
  const value = {...reading('0'),periodStart:'2026-12-01T09:59:59.999999Z',periodEnd:end};
  f.record(value,day(1,11));
  assert.deepEqual((await f.read(day(1,11))).rows[0]?.receipt,{...value,observedAt:day(1,11)});
  assert.equal((await f.read('2026-12-01T11:00:00.001Z')).rows[0]?.receipt,null);
  for (const invalid of [{usedCuSeconds:'1.1'}, {configuredLimitCuSeconds:'NaN'},
    {periodStart:'2026-12-01T11:00:00.001001Z'}]) {
    using g=fixture(); g.add(project,'Blue'); g.inventory(day(1)); g.record(reading('0'),day(1));
    g.record({...reading('1'),...invalid},'2026-12-01T11:00:00.001Z');
    assert.equal((await g.read('2026-12-01T11:00:00.001Z')).rows[0]?.receipt,null);
  }
});

test('plan retries cannot roll back the scan, and a completed empty roster differs from unavailable scope',async()=>{
  using f=fixture(); f.inventory(day(3));
  const older = {neonFreeComputePlan:'other' as const};
  const writePlan = (scan:string) => {
    for (const write of neonFreeComputeWrites(f.db,{...f.job,observedAt:scan},scan,older)) write.run();
  };
  writePlan(day(2)); writePlan(day(3));
  assert.equal(await readNeonFreePlanForScan(f.db,'one',day(3)),'free');
  assert.equal(await readNeonFreePlanForScan(f.db,'one',day(2)),'unconfirmed');
  assert.deepEqual(await f.read(day(3)),{
    plan:'free',inventoryComplete:true,inventoryAt:day(3),page:1,total:0,hasNext:false,rows:[]
  });
  f.sql.exec("UPDATE connections SET collection_cursor='inventory:next'");
  writePlan(day(4));
  assert.equal(await readNeonFreePlanForScan(f.db,'one',day(4)),'unconfirmed');
  f.sql.exec("UPDATE connections SET collection_cursor=NULL, lease_until=0");
  writePlan(day(4)); f.add(project,'Blue'); f.record(reading('1'),day(3));
  assert.equal((await f.read(day(3))).rows[0]?.receipt,null);
  assert.equal(await readNeonFreePlanForScan(f.db,'one',day(4)),'unconfirmed');
  f.sql.exec("UPDATE connections SET status='paused'");
  assert.equal((await f.read(day(3))).inventoryComplete,false);
  assert.equal(await readNeonFreePlanForScan(f.db,'one',day(3)),'unconfirmed');
});

test('existing Free plan evidence seeds the last confirmed scan during migration',()=>{
  for (const plan of ['free','other','unconfirmed']) {
    using f = fixture(false);
    f.sql.prepare("INSERT INTO neon_free_compute_plans (connection_id,generation,scan_started_at,plan) VALUES ('one',0,?,?)")
      .run(day(2),plan);
    f.sql.exec(readFileSync(planHistoryMigration,'utf8'));
    assert.equal(f.sql.prepare('SELECT last_confirmed_free_at FROM neon_free_compute_plans').get()?.last_confirmed_free_at,
      plan==='free' ? day(2) : null);
  }
});
