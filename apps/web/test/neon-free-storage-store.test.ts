import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { neonFreeComputeWrites } from '../src/lib/server/neon-free-compute-store.ts';
import { loadNeonFreeStorageEvidence, neonFreeStorageWrites } from '../src/lib/server/neon-free-storage-store.ts';

const day = (n:number,hour=10) => `2026-12-${String(n).padStart(2,'0')}T${hour}:00:00.000Z`;
const blue = 'project/blue';
const green = 'project/green';
const reading = (usedBytes:string) => ({usedBytes,branches:[{id:'br-main',name:'main',logicalBytes:usedBytes}]});
type Reading = NonNullable<Parameters<typeof neonFreeStorageWrites>[3]['neonFreeStorageProjects']>[number]['reading'];

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const migration of ['0001_initial','0013_collection_inventory','0142_neon_free_compute','0143_neon_free_storage','0147_neon_free_plan_attestation']) {
    sql.exec(readFileSync(new URL(`../../../packages/db/migrations/${migration}.sql`,import.meta.url),'utf8'));
  }
  sql.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,lease_until)
    VALUES ('one','neon','Neon','connected','2026-12-01',0,'active',4102444800000);
    INSERT INTO credentials VALUES ('one','encrypted');`);
  const db = {prepare(query:string) {
    const statement = sql.prepare(query);
    return {bind(...args:SQLInputValue[]) {
      return {all:()=>({results:statement.all(...args)}),run:()=>statement.run(...args)};
    }};
  }} as unknown as D1Database;
  const job = {connectionId:'one',generation:0,leaseToken:'active',observedAt:day(1)};
  let scan = day(1);
  function inventory(stamp:string,scope?:boolean,plan:'free'|'other'|'unconfirmed'='free') {
    scan=stamp;
    sql.prepare("UPDATE connections SET resource_inventory_at=? WHERE id='one'").run(stamp);
    sql.prepare('UPDATE collection_resources SET seen_at=?').run(stamp);
    const page={neonFreeComputePlan:plan,neonFreeStorageOrgScope:scope};
    for(const write of [...neonFreeComputeWrites(db,job,scan,page),...neonFreeStorageWrites(db,job,scan,page)]) write.run();
  }
  function add(id:string,name:string) {
    sql.prepare('INSERT INTO collection_resources VALUES (?,?,?,?)').run('one',id,name,scan);
  }
  function record(id:string,value:Reading,observedAt=scan,scanStartedAt=scan,leaseToken='active') {
    for(const write of neonFreeStorageWrites(db,{...job,observedAt,leaseToken},scanStartedAt,{
      neonFreeStorageProjects:[{resourceId:id,observedAt,reading:value}]
    })) write.run();
  }
  function prove(scanStartedAt:string,leaseToken='active') {
    for(const write of neonFreeStorageWrites(db,{...job,leaseToken},scanStartedAt,{
      neonFreeComputePlan:'free',neonFreeStorageOrgScope:true
    })) write.run();
  }
  return {sql,add,inventory,record,prove,
    read:(stamp:string,page=1,limit=50)=>loadNeonFreeStorageEvidence(db,'one',new Date(stamp),page,limit),
    [Symbol.dispose](){sql.close();}};
}

test('organization sum uses complete scoped inventory across pages and exact decimal bytes beyond int64',async()=>{
  using f=fixture();
  f.inventory(day(1),true);
  assert.equal((await f.read(day(1))).organization,null);
  f.add(blue,'Blue'); f.add(green,'Green');
  f.record(blue,reading('9223372036854775807'));
  assert.equal((await f.read(day(1),1,1)).organization,null);
  f.record(green,reading('3'),day(1,11));
  const first=await f.read(day(1,11),1,1);
  assert.deepEqual(first.organization,{usedBytes:'9223372036854775810',projectCount:2,observedAt:day(1)});
  assert.equal(first.total,2); assert.equal(first.hasNext,true);
  assert.deepEqual(first.rows,[{resourceId:blue,name:'Blue',
    receipt:{...reading('9223372036854775807'),observedAt:day(1)},samples:[{observedAt:day(1),usedBytes:'9223372036854775807'}]}]);
  const last=await f.read(day(1,11),2,1);
  assert.equal(last.rows[0]?.resourceId,green);
  assert.equal(last.hasNext,false);
  const beyond=await f.read(day(1,11),3,1);
  assert.deepEqual(beyond.rows,[]); assert.deepEqual(beyond.organization,first.organization);
  f.inventory(day(2)); f.record(blue,reading('0')); f.record(green,reading('0'));
  assert.equal((await f.read(day(2))).organization,null);
  f.inventory(day(3),true); f.record(blue,reading('0'));
  assert.equal((await f.read(day(3))).organization,null);
  f.record(green,reading('0'));
  assert.deepEqual((await f.read(day(3))).organization,{usedBytes:'0',projectCount:2,observedAt:day(3)});
});

test('gauge decreases, same-day replacements and daily retention preserve chronological samples',async()=>{
  using f=fixture(); f.add(blue,'Blue');
  for(let i=1;i<=11;i++) {
    f.inventory(day(i),true); f.record(blue,reading('500')); f.record(blue,reading(String(500-i)),day(i,11));
    f.record(blue,reading('1000'),day(i));
  }
  assert.deepEqual((await f.read(day(11,11))).rows[0]?.samples,
    Array.from({length:8},(_,i)=>({observedAt:day(i+4,11),usedBytes:String(496-i)})));
  f.record(blue,null,day(11,11)); f.record(blue,reading('600'),day(11,11));
  const withdrawn=await f.read(day(11,11));
  assert.deepEqual(withdrawn.rows,[{resourceId:blue,name:'Blue',receipt:null,samples:[]}]);
  assert.equal(withdrawn.organization,null);
  f.record(blue,reading('0'),day(11,12));
  assert.deepEqual((await f.read(day(11,12))).rows[0]?.samples,[{observedAt:day(11,12),usedBytes:'0'}]);
});

test('scope and watermark guards prevent old, unleased, retired, stale and partial receipts',async()=>{
  using f=fixture(); f.add(blue,'Blue'); f.inventory(day(1),true); f.record(blue,reading('13'));
  f.inventory(day(2),true);
  f.record(blue,reading('14'),day(2,11),day(1));
  f.record(blue,reading('14'),day(2,11),day(2),'old');
  f.record('project/foreign',reading('14'),day(2));
  assert.equal((await f.read(day(2,11))).rows[0]?.receipt,null);
  f.record(blue,reading('15'),day(2,11));
  assert.equal((await f.read(day(2))).organization,null);
  assert.equal((await f.read(day(2,13))).inventoryComplete,false);
  f.sql.exec("UPDATE connections SET collection_cursor='next'");
  assert.deepEqual((await f.read(day(2,11))).rows,[]);
  f.sql.exec("UPDATE connections SET collection_cursor=NULL,collection_started_at='active'");
  assert.equal((await f.read(day(2,11))).organization,null);
  f.sql.exec("UPDATE connections SET collection_started_at=NULL");
  f.sql.prepare('UPDATE collection_resources SET seen_at=?').run(day(1));
  assert.equal((await f.read(day(2,11))).inventoryComplete,false);
  for(const [n,plan] of [[3,'other'],[5,'unconfirmed']] as const) {
    f.inventory(day(n),true,plan); f.record(blue,reading('16'));
    assert.equal((await f.read(day(n))).plan,plan);
    f.inventory(day(n+1),true); f.record(blue,reading('17'));
    assert.deepEqual((await f.read(day(n+1))).rows[0]?.samples,[{observedAt:day(n+1),usedBytes:'17'}]);
  }
  f.sql.prepare('DELETE FROM collection_resources WHERE resource_id=?').run(blue);
  f.add(blue,'Recreated');
  assert.equal((await f.read(day(6))).rows[0]?.receipt,null);
  f.record(blue,reading('0'));
  f.sql.exec("UPDATE connections SET generation=1");
  assert.equal((await f.read(day(6))).inventoryComplete,false);
  f.sql.exec("UPDATE connections SET generation=0,status='paused'");
  assert.equal((await f.read(day(6))).organization,null);
  f.sql.exec("UPDATE connections SET status='connected'; DELETE FROM credentials");
  assert.deepEqual((await f.read(day(6))).rows,[]);
});

test('malformed totals, missing or duplicate branches and conflicting branch sums withdraw the receipt',async()=>{
  using f=fixture(); f.add(blue,'Blue');
  const a=reading('30').branches[0]!;
  const bad:Reading[]=[
    {usedBytes:'030',branches:[a]}, {usedBytes:'2.5',branches:[a]},
    {usedBytes:'30',branches:[]}, {usedBytes:'60',branches:[a,a]},
    {usedBytes:'30',branches:[{...a,logicalBytes:'30.0'}]}, {usedBytes:'31',branches:[a]},
    {usedBytes:'30',branches:[{...a,name:''}]},
  ];
  for(const [i,value] of bad.entries()) {
    f.inventory(day(i+1),true); f.record(blue,reading('30')); f.record(blue,value,day(i+1,11));
    assert.equal((await f.read(day(i+1,11))).rows[0]?.receipt,null);
    assert.equal((await f.read(day(i+1,11))).organization,null);
  }
  f.inventory(day(8),true);
  const branches=[a,{...a,id:'br-dev',name:'development',logicalBytes:'25'}];
  f.record(blue,{usedBytes:'55',branches});
  assert.deepEqual((await f.read(day(8))).rows[0]?.receipt,{usedBytes:'55',branches,observedAt:day(8)});
});

test('large rosters retain paged project evidence and withhold organization totals',async()=>{
  using f=fixture(); f.inventory(day(1),true);
  for(let i=0;i<101;i++) {
    const id='project/p'+i;
    f.add(id,'P'+i); f.record(id,reading('1'));
  }
  const result=await f.read(day(1),1,500);
  assert.equal(result.total,101); assert.equal(result.rows.length,100);
  assert.equal(result.hasNext,true); assert.equal(result.organization,null);
});

test('organization proof requires the live lease and matching initial inventory page',async()=>{
  using f=fixture(); f.add(blue,'Blue'); f.inventory(day(2)); f.record(blue,reading('0'));
  f.prove(day(1)); f.prove(day(2),'wrong');
  f.sql.exec("UPDATE connections SET collection_cursor='inventory:next'");
  f.prove(day(2));
  f.sql.exec("UPDATE connections SET collection_cursor=NULL,lease_until=0");
  f.prove(day(2)); f.record(blue,reading('19'),day(2,11));
  assert.equal((await f.read(day(2,11))).rows[0]?.receipt?.usedBytes,'0');
  assert.equal((await f.read(day(2,11))).organization,null);
  f.sql.exec("UPDATE connections SET lease_until=4102444800000");
  f.prove(day(2));
  assert.equal((await f.read(day(2,11))).organization?.usedBytes,'0');
});
