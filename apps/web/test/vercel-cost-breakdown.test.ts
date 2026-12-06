import assert from 'node:assert/strict';
import { readdirSync,readFileSync } from 'node:fs';
import { DatabaseSync,type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { VercelChargeKind,VercelCostBreakdownEvidence } from '../../../packages/plugin-sdk/src/cost.ts';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/types.ts';
import { accountKey,mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from '../src/lib/server/collector.ts';
import { vercelDailyChargeProvenanceWrites } from '../src/lib/server/vercel-billing-coverage.ts';
import { loadVercelCostBreakdown,loadVercelProductBreakdownDays,vercelDailyCostRecordWrites } from '../src/lib/server/vercel-cost-breakdown.ts';

const resource='organization/org_a';
const chargeStart='2026-11-01T07:00:00.000Z';
const chargeEnd='2026-11-02T08:00:00.000Z';
const date='2026-11-01';
const first='2026-11-02T12:00:00.000Z';
const second='2026-11-02T13:00:00.000Z';
const third='2026-11-02T14:00:00.000Z';
const proof={products:[{id:'sku.X',label:'Compute',amount:'0.10000000000000001'}],
  teams:[{id:'team_T',label:'Engineering',amount:'0.3'}],teamUnallocated:'-0.19999999999999999'};
const amount='0.10000000000000001';
const empty={products:null,teams:null};
const job={connectionId:'v',leaseToken:'active',generation:0,observedAt:chargeEnd};
const reading={date,currency:'USD',amount,chargeStart,chargeEnd,observedAt:first,projects:[],
  sourceRecordKey:JSON.stringify(['vercel.daily_billed_cost',resource,'USD',chargeStart,chargeEnd])};

async function setup(sql:DatabaseSync) {
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  sql.limits.exprDepth=100;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token) VALUES
    ('v','vercel','Org','connected','2026-11-01',0,'active');
    INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('v','2026-11-01','2026-11-01','pending')`);
  let lastPlan:string[]=[];
  const db={prepare(query:string) {return {bind(...args:SQLInputValue[]) {
    return {all:()=>{
      lastPlan=sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(item=>String(item.detail));
      return {results:sql.prepare(query).all(...args)};
    },run:()=>sql.prepare(query).run(...args)};
  }}}} as unknown as D1Database;
  const payer=await accountKey('vercel','org_a');
  async function collect(observedAt:string,vercelBreakdown?:VercelCostBreakdownEvidence,lease:CollectionJob=job,billedCost=amount,day=pacificDay(date),vercelChargeKind:VercelChargeKind='usage') {
    const point:ProviderObservation={kind:'cost',unit:'money',coverage:'account',quality:'actual',source:'api',completeness:'complete',
      metricId:'vercel.daily_billed_cost',resourceId:resource,observedAt,periodStart:day.periodStart,periodEnd:day.periodEnd,
      currency:'USD',reportedDate:day.date,value:billedCost,costEvidence:{billingAccountId:'org_a',focusInputVersion:'1.3',billedCost,vercelBreakdown,vercelChargeKind}};
    const records=await mapCostRecords('vercel',lease.connectionId,[point]);
    sql.exec('BEGIN');
    try {
      for (const statement of vercelDailyCostRecordWrites(db,lease,{observations:[point]},records)) await statement.run();
      for (const statement of vercelDailyChargeProvenanceWrites(db,lease,{observations:[point]},records)) await statement.run();
      sql.exec('COMMIT');
    } catch (error) {sql.exec('ROLLBACK'); throw error;}
  }
  const read=(observedAt:string)=>loadVercelCostBreakdown(db,'v',payer,[{...reading,observedAt}],observedAt);
  return {db,payer,collect,read,plan:()=>lastPlan};
}

test('missing, conflicting and stale FOCUS breakdowns cannot acquire or recover detail at the same revision',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,read}=await setup(sql);
  await collect(first);
  await collect(first,proof);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM vercel_daily_cost_breakdowns').get()?.n,0);
  assert.deepEqual(await read(first),empty);
  await collect(second,proof,{...job,historyDate:date});
  assert.deepEqual(await read(second),{products:[proof.products],teams:[proof.teams]});
  await collect(second,{...proof,products:[{...proof.products[0]!,label:'A different label'}]});
  await collect(second,proof);
  assert.deepEqual(await read(second),{products:null,teams:[proof.teams]});
  await collect(first,undefined);
  assert.deepEqual(await read(second),{products:null,teams:[proof.teams]});
  await collect(second,{products:proof.products});
  assert.deepEqual(await read(second),empty);
  await collect(third,proof);
  assert.deepEqual(await read(second),empty);
  assert.deepEqual(await read(third),{products:[proof.products],teams:[proof.teams]});
  await collect(third,proof,job,'3');
  assert.deepEqual(await read(third),empty);
});

test('leases, history dates, amounts, payer, charge day, and group reconciliation bind both FOCUS dimensions',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,read,db,payer}=await setup(sql);
  for (const lease of [{...job,generation:9},{...job,leaseToken:'released'},{...job,historyDate:'2026-11-02'}]) {
    await collect(first,proof,lease);
  }
  assert.deepEqual(await read(first),empty);
  await collect(first,{...proof,teamUnallocated:'0'});
  assert.deepEqual(await read(first),{products:[proof.products],teams:null});
  await collect(second,{products:proof.products,teams:[],teamUnallocated:amount});
  assert.deepEqual(await read(second),{products:[proof.products],teams:[[]]});
  assert.deepEqual(await loadVercelCostBreakdown(db,'other',payer,[{...reading,observedAt:second}],second),empty);
  assert.deepEqual(await loadVercelCostBreakdown(db,'v',await accountKey('vercel','org_b'),[{...reading,observedAt:second}],second),empty);
  for (const changed of [{amount:'0.1'},{currency:'EUR'},{date:'2026-11-02'},{chargeEnd:'2026-11-02T07:00:00.000Z'},
    {sourceRecordKey:'bad key'}]) {
    assert.deepEqual(await loadVercelCostBreakdown(db,'v',payer,[{...reading,observedAt:second,...changed}],second),empty);
  }
  sql.exec("UPDATE vercel_daily_cost_breakdowns SET team_unallocated='999'");
  assert.deepEqual(await read(second),{products:[proof.products],teams:null});
  await collect(third);
  assert.deepEqual(await read(third),empty);
  assert.deepEqual(await read(second),empty);
});

test('FOCUS comparison bounds rows and encoded bytes independently per dimension and follows the requested day order', async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,db,payer}=await setup(sql);
  for (const [count,label] of [[128,'Compute'],[50,'A'.repeat(245)]] as const) {
    const receipts=[];
    for (let i=0;i<41;i++) {
      const day=pacificDay(new Date(Date.UTC(2026,7,i+1)).toISOString().slice(0,10));
      const products=Array.from({length:count},(_,n)=>({id:'sku-'+n,label,amount:n ? '0' : amount}));
      const teams=[{id:'team_A',label:day.date,amount}];
      const observedAt=new Date(Date.parse(day.periodEnd)+(label.length>10 ? 1 : 0)).toISOString();
      await collect(observedAt,{products,teams,teamUnallocated:'0'},{...job,observedAt},amount,day);
      receipts.unshift({...reading,date:day.date,chargeStart:day.periodStart,chargeEnd:day.periodEnd,observedAt,
        sourceRecordKey:JSON.stringify(['vercel.daily_billed_cost',resource,'USD',day.periodStart,day.periodEnd])});
    }
    const cap=await loadVercelCostBreakdown(db,'v',payer,receipts,third);
    assert.equal(cap.products,null);
    assert.equal(cap.productsLimited,true);
    assert.deepEqual(await loadVercelProductBreakdownDays(db,'v',payer,receipts,third),{state:'too_many'});
    assert.equal(cap.productUsageLimited,undefined);
    sql.prepare("UPDATE vercel_daily_cost_breakdowns SET product_usage='[]' WHERE source_record_key=?").run(receipts[0]!.sourceRecordKey);
    const assessed=await loadVercelCostBreakdown(db,'v',payer,receipts,third);
    assert.equal(assessed.productUsageLimited,true);
    assert.equal(cap.teamsLimited,undefined);
    assert.deepEqual(cap.teams?.map(day=>day[0]?.label),receipts.map(day=>day.date));
    const short=await loadVercelCostBreakdown(db,'v',payer,receipts.slice(0,2),third);
    assert.equal(short.products?.[0]?.length,count);
    assert.equal(short.products?.length,2);
    assert.equal(short.productsLimited,undefined);
    sql.prepare('UPDATE vercel_daily_cost_breakdowns SET products=NULL WHERE source_record_key=?').run(receipts[0]!.sourceRecordKey);
    const missing=await loadVercelCostBreakdown(db,'v',payer,receipts,third);
    assert.equal(missing.products,null);
    assert.equal(missing.productsLimited,undefined);
    assert.deepEqual(await loadVercelProductBreakdownDays(db,'v',payer,receipts,third),{state:'too_many'});
  }
});

test('latest equivalent peer FOCUS receipts can contradict local groups but cannot supply them',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,db,payer,plan}=await setup(sql);
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token) VALUES
    ('peer','vercel','Other credential','connected','2026-11-01',0,'active'),
    ('tied','vercel','Third credential','connected','2026-11-01',0,'active')`);
  const local=(cutoff:string)=>loadVercelCostBreakdown(db,'v',payer,[reading],cutoff);
  const peerJob={...job,connectionId:'peer'};
  await collect(first,proof);
  await collect(second,{...proof,products:[{...proof.products[0]!,id:'another-sku'}]},peerJob);
  assert.deepEqual(await local(first),{products:[proof.products],teams:[proof.teams]});
  assert.deepEqual(await local(second),{products:null,teams:[proof.teams]});
  assert.ok(plan().some(detail=>detail.includes('SEARCH peer USING INDEX vercel_comparison_payer_day')));
  await collect(third,{...proof,products:[{...proof.products[0]!,label:'Display name updated'}]},peerJob);
  assert.deepEqual(await local(third),{products:[proof.products],teams:[proof.teams]});
  const tied={...job,connectionId:'tied'};
  await collect(third,{products:proof.products,teams:[],teamUnallocated:amount},tied);
  assert.deepEqual(await local(third),{products:[proof.products],teams:null});
  await collect(third,{products:proof.products},tied);
  assert.deepEqual(await local(third),{products:[proof.products],teams:null});
  const latest='2026-11-02T15:00:00.000Z';
  await collect(latest,undefined,peerJob);
  assert.deepEqual(await local(latest),empty);
  const next='2026-11-02T16:00:00.000Z';
  await collect(next,proof,peerJob);
  await collect(next,{products:proof.products},job);
  assert.deepEqual(await loadVercelCostBreakdown(db,'v',payer,[{...reading,observedAt:next}],next),
    {products:[proof.products],teams:null});
});

test('the bounded peer scan marks both dimensions limited when credentials exceed its ceiling',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,read,db,payer}=await setup(sql);
  await collect(first,proof);
  const columns=sql.prepare('PRAGMA table_info(cost_records)').all().map(r=>r.name).filter(c=>c!=='connection_id').join(',');
  sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<257)
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
      SELECT 'peer'||n,'vercel','peer','connected','2026-11-01',0,'active' FROM ids;
    INSERT INTO cost_records(connection_id,${columns})
      SELECT c.id,${columns} FROM cost_records m CROSS JOIN (SELECT id FROM connections WHERE id<>'v') c
      WHERE m.connection_id='v'`);
  assert.deepEqual(await read(first),{products:null,teams:null,productsLimited:true,teamsLimited:true});
  assert.deepEqual(await loadVercelProductBreakdownDays(db,'v',payer,[reading],first),{state:'too_many'});
  const day=pacificDay('2026-10-31');
  await collect(day.periodEnd,{...proof,productUsage:[]},{...job,observedAt:day.periodEnd},amount,day);
  const assessed={...reading,date:day.date,chargeStart:day.periodStart,chargeEnd:day.periodEnd,observedAt:day.periodEnd,
    sourceRecordKey:JSON.stringify(['vercel.daily_billed_cost',resource,'USD',day.periodStart,day.periodEnd])};
  assert.deepEqual(await loadVercelCostBreakdown(db,'v',payer,[reading,assessed],third),
    {products:null,teams:null,productsLimited:true,teamsLimited:true,productUsageLimited:true});
});

const item={id:'sku.X',unit:'GB-hours',quantity:'2.00000000000000001',effectiveCost:'0.2'};

test('current, sparse and empty product assessments are distinct from absent or tied conflicting evidence',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,db,payer}=await setup(sql);
  const products=[...proof.products,{id:'credit',label:'Credit',amount:'-1'},{id:'zero',label:'Empty',amount:'0'}];
  const zero={id:'zero',unit:'requests',quantity:'0',effectiveCost:'0'};
  const billed='-0.89999999999999999';
  const assessed={products,productUsage:[item,zero]};
  const signed=(observedAt:string)=>loadVercelCostBreakdown(db,'v',payer,[{...reading,amount:billed,observedAt}],third);
  await collect(first,assessed,job,billed);
  assert.deepEqual((await signed(first)).productUsage,[[item,zero]]);
  await collect(first,{...assessed,productUsage:[]},job,billed);
  await collect(first,assessed,job,billed);
  assert.equal((await signed(first)).productUsage,undefined);
  assert.equal((await signed(first)).products?.[0]?.length,3);
  await collect(second,{products,productUsage:[]},job,billed);
  assert.deepEqual((await signed(second)).productUsage,[[]]);
  await collect(second,{products},job,billed);
  await collect(second,{products,productUsage:[]},job,billed);
  assert.equal((await signed(second)).productUsage,undefined);
  await collect(third,assessed,job,billed);
  assert.equal((await signed(second)).productUsage,undefined);
  assert.deepEqual((await signed(third)).productUsage,[[item,zero]]);
});

test('product usage rejects uncorroborated, invalid, overbounded and impossible triples independently of BilledCost',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,read}=await setup(sql);
  const signedProducts=[...proof.products,{id:'credit',label:'Credit',amount:'-1'},{id:'offset',label:'Offset',amount:'1'}];
  const invalid=[
    [{...item,id:'bad'}],[{...item,id:'credit'}],[{...item,quantity:'-1'}],[{...item,quantity:'0'}],[{...item,effectiveCost:'0.1'}],
    [{...item,unit:'USD'}],[{...item,quantity:'3.0'}],[item,item],[{...item,quantity:'2'.repeat(129)}],
    [{...item,unit:'requests',label:'injected'}],
  ];
  for (const [i,productUsage] of invalid.entries()) {
    const at=new Date(Date.parse(first)+i).toISOString();
    await collect(at,{...proof,products:signedProducts,productUsage});
    const result=await read(at);
    assert.equal(result.productUsage,undefined);
    assert.equal(result.products?.[0]?.length,3);
    assert.deepEqual(result.teams,[proof.teams]);
  }
  await collect(second,{...proof,products:[{...proof.products[0]!,amount:'1'}],productUsage:[]});
  assert.deepEqual(await read(second),{products:null,teams:[proof.teams]});
  await collect(third,{...proof,productUsage:[item]});
  assert.deepEqual((await read(third)).productUsage,[[item]]);
  for (const invalidItem of invalid) {
    sql.prepare('UPDATE vercel_daily_cost_breakdowns SET product_usage=?').run(JSON.stringify(invalidItem));
    assert.equal((await read(third)).productUsage,undefined);
  }
});

test('newest payer peer can veto just the usage proof while agreeing on both billed dimensions',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,db,payer,plan}=await setup(sql);
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES ('peer','vercel','Peer','connected','2026-11-01',0,'active')`);
  const local=(cutoff:string)=>loadVercelCostBreakdown(db,'v',payer,[reading],cutoff);
  const peer={...job,connectionId:'peer'};
  const base={products:[proof.products],teams:[proof.teams]};
  await collect(first,{...proof,productUsage:[item]});
  for (const [i,productUsage] of [[{...item,unit:'requests'}],[{...item,quantity:'2'}],[{...item,effectiveCost:'0.3'}],[],undefined].entries()) {
    const at=new Date(Date.parse(second)+i).toISOString();
    await collect(at,{...proof,productUsage},peer);
    assert.deepEqual(await local(at),base);
    assert.ok(plan().some(d=>d.includes('SEARCH peer USING INDEX vercel_comparison_payer_day')));
  }
  await collect(third,{...proof,products:[{...proof.products[0]!,label:'Renamed'}],productUsage:[item]},peer);
  assert.deepEqual(await local(third),{...base,productUsage:[[item]]});
  assert.deepEqual(await loadVercelCostBreakdown(db,'v',payer,[reading],third,false),base);
  sql.exec('ALTER TABLE vercel_daily_cost_breakdowns DROP COLUMN product_usage');
  assert.deepEqual(await loadVercelCostBreakdown(db,'v',payer,[reading],third,false),base);
  assert.equal((await loadVercelCostBreakdown(db,'v',payer,[reading,reading],third)).productUsage,undefined);
});

test('a pre-migration receipt still provides its legacy dimensions',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,read}=await setup(sql);
  await collect(first,proof);
  sql.exec('ALTER TABLE vercel_daily_cost_breakdowns DROP COLUMN product_usage');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0153_vercel_product_usage_proofs.sql',import.meta.url),'utf8'));
  assert.deepEqual(await read(first),{products:[proof.products],teams:[proof.teams]});
});


test('product usage byte bounds preserve product totals and distinguish missing proof from a comparison limit',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,db,payer}=await setup(sql);
  const rows=[];
  const products=Array.from({length:50},(_,n)=>({id:'sku-'+n,label:'Product',amount:n?'0':amount}));
  const usage=products.map(({id})=>({...item,id,unit:'ユ'.repeat(80)}));
  for (let i=0;i<41;i++) {
    const day=pacificDay(new Date(Date.UTC(2026,7,i+1)).toISOString().slice(0,10));
    const observedAt=day.periodEnd;
    await collect(observedAt,{products,productUsage:usage},{...job,observedAt},amount,day);
    rows.push({...reading,date:day.date,chargeStart:day.periodStart,chargeEnd:day.periodEnd,observedAt,
      sourceRecordKey:JSON.stringify(['vercel.daily_billed_cost',resource,'USD',day.periodStart,day.periodEnd])});
  }
  const read=(dates=rows)=>loadVercelCostBreakdown(db,'v',payer,dates,third);
  assert.equal((await read(rows.slice(0,1))).productUsage?.[0]?.length,50);
  const limited=await read();
  assert.equal(limited.productUsageLimited,true);
  assert.equal(limited.productUsage,undefined);
  assert.equal(limited.products?.length,41);
  const oversized=usage.map(u=>({...u,unit:'ユ'.repeat(100)}));
  const day=pacificDay(rows[0]!.date);
  const observedAt=new Date(Date.parse(day.periodEnd)+1).toISOString();
  await collect(observedAt,{products,productUsage:oversized},{...job,observedAt},amount,day);
  rows[0]={...rows[0]!,observedAt};
  const missing=await read();
  assert.equal(missing.productUsageLimited,undefined);
  assert.equal(missing.productUsage,undefined);
  assert.equal(missing.products?.length,41);
});

test('daily SKU partitions survive unrelated missing, malformed and peer-conflicting dates',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,db,payer}=await setup(sql);
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES ('peer','vercel','Peer','connected','2026-11-01',0,'active')`);
  const days=Array.from({length:7},(_,n)=>pacificDay('2026-10-2'+n));
  const rows=days.map(day=>({...reading,date:day.date,chargeStart:day.periodStart,chargeEnd:day.periodEnd,observedAt:day.periodEnd,
    sourceRecordKey:JSON.stringify(['vercel.daily_billed_cost',resource,'USD',day.periodStart,day.periodEnd])}));
  for (const [i,day] of days.entries()) {
    await collect(day.periodEnd,i===1 ? undefined : proof,{...job,observedAt:day.periodEnd},amount,day);
  }
  for (const i of [1,2,3]) {
    const day=days[i]!;
    const evidence=i===2 ? {products:[{...proof.products[0]!,id:'different'}]} : proof;
    await collect(day.periodEnd,evidence,{...job,connectionId:'peer',observedAt:day.periodEnd},amount,day);
  }
  const corrupt=(i:number,groups:unknown)=>sql.prepare('UPDATE vercel_daily_cost_breakdowns SET products=? WHERE connection_id=? AND source_record_key=?')
    .run(JSON.stringify(groups),'v',rows[i]!.sourceRecordKey);
  corrupt(3,['malformed SKU']);
  corrupt(4,[{...proof.products[0]!,amount:'1'}]);
  corrupt(5,[...proof.products,{id:'credit',label:'Credit',amount:'-1'},{id:'offset',label:'Offset',amount:'1'}]);
  sql.exec('ALTER TABLE vercel_daily_cost_breakdowns DROP COLUMN product_usage');
  sql.exec('ALTER TABLE vercel_daily_cost_breakdowns RENAME COLUMN teams TO unrelated_teams');
  sql.exec('ALTER TABLE vercel_daily_cost_breakdowns RENAME COLUMN team_unallocated TO unrelated_unallocated');
  const read=(requested:typeof rows,key=payer)=>loadVercelProductBreakdownDays(db,'v',key,requested,third);
  assert.deepEqual(await read(rows),{state:'ready',days:[{date:'2026-10-20',products:proof.products},{date:'2026-10-26',products:proof.products}]});
  assert.deepEqual(await read(rows.slice(1,-1)),{state:'unavailable'});
  assert.deepEqual(await read(rows,await accountKey('vercel','other')),{state:'unavailable'});
  const lastOnly={state:'ready',days:[{date:'2026-10-26',products:proof.products}]};
  assert.deepEqual(await read([{...rows[0]!,sourceRecordKey:'invalid'},...rows.slice(1)]),lastOnly);
  assert.deepEqual(await read([{...rows[0]!,observedAt:first},...rows.slice(1)]),lastOnly);
  assert.deepEqual(await read([rows[0]!,...rows]),lastOnly);
  assert.deepEqual(await loadVercelProductBreakdownDays(db,'v',payer,rows,rows[5]!.observedAt),
    {state:'ready',days:[{date:'2026-10-20',products:proof.products}]});
});

test('SKU days recheck exact local classification and every newer or tied payer peer before admitting products',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {collect,db,payer}=await setup(sql);
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token) VALUES
    ('peer','vercel','Peer','connected','2026-11-01',0,'active'),('later','vercel','Later peer','connected','2026-11-01',0,'active')`);
  const peer={...job,connectionId:'peer'};
  const later={...job,connectionId:'later'};
  const read=(asOf:string)=>loadVercelProductBreakdownDays(db,'v',payer,[reading],asOf);
  const ready={state:'ready',days:[{date,products:proof.products}]};
  await collect(first,proof);
  await collect(second,proof,peer);
  await collect(third,proof,later);
  assert.deepEqual(await read(third),ready);
  await collect(second,proof,peer,amount,pacificDay(date),'adjustment');
  assert.deepEqual(await read(first),ready);
  assert.deepEqual(await read(third),{state:'unavailable'});
  await collect(third,proof,peer);
  assert.deepEqual(await read(third),ready);
  sql.exec("UPDATE cost_records SET reported_date=NULL WHERE connection_id='peer'");
  assert.deepEqual(await read(third),{state:'unavailable'});
  sql.exec("UPDATE cost_records SET reported_date='2026-11-01' WHERE connection_id='peer'");
  sql.exec("DELETE FROM vercel_daily_charge_provenance WHERE connection_id='peer'");
  assert.deepEqual(await read(third),{state:'unavailable'});
  await collect(first,proof,job,amount,pacificDay(date),'non_usage');
  assert.deepEqual(await read(first),{state:'unavailable'});
  assert.deepEqual((await loadVercelCostBreakdown(db,'v',payer,[reading],first)).products,[proof.products]);
});
