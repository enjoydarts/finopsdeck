import assert from 'node:assert/strict';
import { readdirSync,readFileSync } from 'node:fs';
import { DatabaseSync,type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { accountKey,mapCostRecords,moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import { syncProviderPage } from '../../../packages/providers/src/index.ts';
import type { CollectionJob } from '../src/lib/server/collector.ts';
import { loadMoonshotProductReceipts } from '../src/lib/server/moonshot-product-receipts.ts';
import { moonshotBillingWrites } from '../src/lib/server/moonshot-wallet-receipts.ts';

const date='2026-12-01';
const first='2026-12-02T00:00:00.000Z';
const second='2026-12-02T01:00:00.000Z';
const third='2026-12-02T02:00:00.000Z';
const last='2026-12-02T03:00:00.000Z';
const baseJob = {connectionId:'local',generation:1,leaseToken:'claimed',observedAt:first};
const unavailable = {state:'unavailable'};
const group = {id:'product/API/Text/Kimi',label:'API · Text · Kimi',amount:'1.23456'};
const ready = {state:'ready',products:[[group]]};
const fees = {total_fee:123456,recharge_fee:100000,voucher_fee:23456};
const absent = {data:[],has_more:false,next:null};
const payer = await accountKey('moonshot','global/native-payer');

function reading(observedAt=first,day=date,key=payer) {
  const {periodStart:chargeStart,periodEnd:chargeEnd}=moonshotReportingDay(day);
  return {date:day,observedAt,currency:'USD',amount:'1.23456',chargeStart,chargeEnd,
    sourceRecordKey:JSON.stringify([moonshotDailyCharge,key,day]),projects:[]};
}

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  const connect=(id:string)=>sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES (?,'moonshot',?,'connected','2026-01-01',0,1,'claimed')`).run(id,id);
  connect('local');
  sql.prepare("INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('local',?,?,'pending')").run(date,date);
  let plan='';
  const db={prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({
    all:()=>{
      plan=sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>row.detail).join('\n');
      return {results:sql.prepare(query).all(...args)};
    },run:()=>sql.prepare(query).run(...args)
  })})} as unknown as D1Database;
  async function collect(observedAt:string,options:{product?:string|null;amounts?:typeof fees;empty?:boolean;job?:CollectionJob;
    payerId?:string;region?:'china'|'global';day?:string}={}) {
    const job=options.job ?? baseJob;
    const day=options.day ?? date;
    const amounts=options.amounts ?? fees;
    const bill={date:day,model_details:[],...amounts};
    const product={product:options.product ?? 'Kimi',product_type:'API',business_type:'Text',...amounts};
    const replies:Record<string,unknown>={
      organizations:{id:options.payerId ?? 'native-payer'},daily_bills:{...absent,data:options.empty ? [] : [bill]},
      product_bills:{...absent,data:options.product===null ? [] : [product]},completions:absent,
      projects:{data:[]},account:{available_balance:0,total_consume:0,total_recharge_amount:0,total_voucher_amount:0},
      rate_limits:{max_concurrency:1,max_requests_per_minute:1,max_token_per_minute:1,max_token_per_day:1},
    };
    const page=await syncProviderPage('moonshot',{apiKey:'sk-admin-test',region:options.region ?? 'global'},
      {...(job.historyDate===undefined ? {kind:'snapshot'} as const : {kind:'history',date:day} as const),
        observedAt,receivedAt:()=>observedAt},async url=>{
        const key=new URL(String(url)).pathname.split('/').at(-1)!;
        assert.ok(key in replies);
        return Response.json(replies[key]);
      });
    const records=await mapCostRecords('moonshot',job.connectionId,page.observations);
    const statements=await moonshotBillingWrites(db,job,page,records,observedAt,observedAt);
    sql.exec('BEGIN');
    try {
      for(const statement of statements) await statement.run();
      sql.exec('COMMIT');
    } catch(error){sql.exec('ROLLBACK'); throw error;}
  }
  const read=(stamp=first,cutoff=stamp)=>loadMoonshotProductReceipts(db,'local',[reading(stamp)],cutoff);
  return {sql,db,connect,collect,read,plan:()=>plan,[Symbol.dispose]:()=>sql.close()};
}

test('only a winning native bill may acquire product funding, and a tied conflict or omission sticks until correction',async()=>{
  using f=fixture();
  for(const job of [{...baseJob,leaseToken:'expired'},{...baseJob,generation:2},{...baseJob,historyDate:'2026-11-30'}]) {
    await f.collect(first,{job});
  }
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM cost_records').get()?.n,0);
  await f.collect(first,{product:null});
  await f.collect(first);
  assert.deepEqual(await f.read(),unavailable);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM moonshot_daily_product_receipts').get()?.n,0);
  await f.collect(second,{job:{...baseJob,historyDate:date}});
  await f.collect(second);
  assert.deepEqual(await f.read(second),ready);
  await f.collect(second,{product:'Other'});
  await f.collect(second);
  assert.deepEqual(await f.read(second),unavailable);
  await f.collect(third);
  await f.collect(first,{product:null});
  assert.deepEqual(await f.read(third),ready);
  await f.collect(third,{empty:true});
  await f.collect(third);
  assert.deepEqual(await f.read(third),unavailable);
  await f.collect(last);
  await f.collect(last,{amounts:{total_fee:300,recharge_fee:300,voucher_fee:0}});
  assert.deepEqual(await f.read(last),unavailable);
});

test('product receipts require exact local payer, bounds, amount, currency and observation time',async()=>{
  using f=fixture();
  await f.collect(first);
  for (const changed of [{currency:'CNY'},{date:'2026-12-02'},{chargeStart:first},{chargeEnd:first},{amount:'1.234560'},
    {sourceRecordKey:reading(first,date,'a'.repeat(64)).sourceRecordKey},{observedAt:second}]) {
    assert.deepEqual(await loadMoonshotProductReceipts(f.db,'local',[{...reading(),...changed}],last),unavailable);
  }
  assert.deepEqual(await loadMoonshotProductReceipts(f.db,'peer',[reading()],first),unavailable);
  assert.deepEqual(await f.read(first,'2026-12-01T23:59:00.000Z'),unavailable);
  f.sql.exec("UPDATE moonshot_daily_product_receipts SET proof=json_set(proof,'$.cash','0')");
  assert.deepEqual(await f.read(),unavailable);
  await f.collect(second,{region:'china'});
  const cny=reading(second,date,await accountKey('moonshot','china/native-payer'));
  assert.deepEqual(await loadMoonshotProductReceipts(f.db,'local',[{...cny,currency:'CNY'}],second),ready);
  f.sql.exec("DELETE FROM connections WHERE id='local'");
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM moonshot_daily_product_receipts').get()?.n,0);
});

test('only the newest verified equivalent peers veto detail, including funding disagreements and withdrawals',async()=>{
  using f=fixture();
  f.connect('peer'); f.connect('another');
  const peer={...baseJob,connectionId:'peer'},another={...baseJob,connectionId:'another'};
  await f.collect(first);
  await f.collect(second,{job:peer,amounts:{...fees,recharge_fee:23456,voucher_fee:100000}});
  assert.deepEqual(await f.read(first,first),ready);
  assert.deepEqual(await f.read(first,second),unavailable);
  await f.collect(third,{job:another});
  assert.deepEqual(await f.read(first,third),ready);
  assert.match(f.plan(),/SEARCH m USING INDEX moonshot_bill_peer_revision \(source_record_key=\? AND observed_at>\? AND observed_at<\?\)/);
  await f.collect(third,{job:peer,product:null});
  assert.deepEqual(await f.read(first,third),unavailable);
  f.sql.exec("UPDATE cost_records SET service_name='unverified' WHERE connection_id='peer'");
  assert.deepEqual(await f.read(first,third),ready);
  await f.collect(last,{job:another,empty:true});
  assert.deepEqual(await f.read(first,last),unavailable);
  await f.collect(last,{product:null});
  assert.deepEqual(await f.read(last),unavailable);
});

test('a later matching peer cannot override a verified contrary organization charge or withdrawal',async()=>{
  using f=fixture();
  f.connect('contrary'); f.connect('matching');
  const contrary={...baseJob,connectionId:'contrary'},matching={...baseJob,connectionId:'matching'};
  await f.collect(first);
  assert.deepEqual(await f.read(first,last),ready);
  await f.collect(second,{job:contrary,empty:true});
  await f.collect(last,{job:matching});
  assert.deepEqual(await f.read(first,last),unavailable);
  await f.collect(third,{job:contrary,amounts:{total_fee:4,recharge_fee:4,voucher_fee:0}});
  assert.deepEqual(await f.read(first,last),unavailable);
  await f.collect(last,{job:contrary});
  assert.deepEqual(await f.read(first,last),ready);
});

test('an indexed peer workload over the limit fails explicitly',async()=>{
  using f=fixture();
  await f.collect(first);
  const columns=f.sql.prepare('PRAGMA table_info(cost_records)').all().map(r=>r.name).filter(c=>c!=='connection_id').join(',');
  f.sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<257)
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      SELECT 'peer'||n,'moonshot','peer','connected','2026-12-01',0 FROM ids;
    INSERT INTO cost_records(connection_id,${columns})
      SELECT c.id,${columns} FROM cost_records m CROSS JOIN (SELECT id FROM connections WHERE id<>'local') c
      WHERE m.connection_id='local'`);
  assert.deepEqual(await f.read(),{state:'too_many'});
});

test('combined product windows preserve day order and bound decoded rows and encoded bytes',async()=>{
  using f=fixture();
  const rows=[];
  for(let i=0;i<40;i++) {
    const day=new Date(Date.UTC(2026,8,i+1)).toISOString().slice(0,10);
    const stamp=moonshotReportingDay(day).readyAt;
    await f.collect(stamp,{day,product:'Kimi-'+i});
    rows.unshift(reading(stamp,day));
  }
  const complete=await loadMoonshotProductReceipts(f.db,'local',rows,last);
  assert.equal(complete.state,'ready');
  if (complete.state==='ready') assert.deepEqual(complete.products.map(p=>p[0]!.id),
    rows.map((_,i)=>'product/API/Text/Kimi-'+(rows.length-i-1)));
  const expanded=(count:number,padding:number)=>{
    const products=Array.from({length:count},(_,i)=>{
      const product='K'+String(i).padStart(3,'0')+'a'.repeat(padding);
      return {id:'product/API/Text/'+product,label:'API · Text · '+product,amount:i ? '0' : '1.23456',
        cash:i ? '0' : '1',voucher:i ? '0' : '0.23456'};
    });
    return JSON.stringify({cash:'1',voucher:'0.23456',products});
  };
  for(const proof of [expanded(90,0),expanded(40,125)]) {
    f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=?').run(proof);
    assert.equal((await loadMoonshotProductReceipts(f.db,'local',rows.slice(0,2),last)).state,'ready');
    assert.deepEqual(await loadMoonshotProductReceipts(f.db,'local',rows,last),{state:'too_many'});
  }
  f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=NULL WHERE source_record_key=?').run(rows[0]!.sourceRecordKey);
  assert.deepEqual(await loadMoonshotProductReceipts(f.db,'local',rows,last),unavailable);
  assert.deepEqual(await loadMoonshotProductReceipts(f.db,'local',[...rows,...rows],last),{state:'too_many'});
});
