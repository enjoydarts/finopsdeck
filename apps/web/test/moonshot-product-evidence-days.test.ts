import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import type { DailyCostReading } from '../src/lib/server/daily-cost-evidence.ts';
import { loadMoonshotProductEvidenceDays, loadMoonshotProductReceipts } from '../src/lib/server/moonshot-product-receipts.ts';

const payer='b'.repeat(64);
const other='c'.repeat(64);
const cutoff='2026-12-02T12:00:00.000Z';
const product={id:'product/API/Text/Kimi',label:'API · Text · Kimi',amount:'1.00001'};
const proof=JSON.stringify({cash:'1',voucher:'0.00001',products:[{...product,cash:'1',voucher:'0.00001'}]});
const zero=JSON.stringify({cash:'0',voucher:'0',products:[]});
function reading(day:number,amount='1.00001',owner=payer):DailyCostReading {
  const date=new Date(Date.UTC(2026,9,day)).toISOString().slice(0,10);
  const {periodStart:chargeStart,periodEnd:chargeEnd,readyAt:observedAt}=moonshotReportingDay(date);
  return {date,observedAt,chargeStart,chargeEnd,currency:'USD',amount,sourceRecordKey:JSON.stringify([moonshotDailyCharge,owner,date]),projects:[]};
}

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  sql.limits.exprDepth=100;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('local','moonshot','Kimi','connected','2026-01-01',0),('peer','moonshot','Sibling','connected','2026-01-01',0)`);
  let plans:string[]=[], returnedProofs=0;
  const db={prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({all:()=>{
    plans=sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail));
    const results=sql.prepare(query).all(...args);
    returnedProofs=results.filter(r=>typeof r.proof==='string').length;
    return {results};
  }})})} as unknown as D1Database;
  function retain(r:DailyCostReading,detail:string|null=proof,id='local') {
    const owner=JSON.parse(r.sourceRecordKey)[1];
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,
      grain,scope,completeness,observed_at) VALUES (?,?,'moonshot/1','provider_api',
        'https://platform.kimi.ai/docs/admin-api/billing-daily-bills',?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,r.sourceRecordKey,owner,r.chargeStart,r.chargeEnd,r.date,r.amount,moonshotDailyCharge,r.observedAt);
    if(detail!==null) sql.prepare(`INSERT INTO moonshot_daily_product_receipts(connection_id,source_record_key,observed_at,
      billing_account_key,currency,reported_date,charge_period_start,charge_period_end,reported_cost,proof)
      VALUES (?,?,?,?,'USD',?,?,?,?,?)`).run(id,r.sourceRecordKey,r.observedAt,owner,r.date,r.chargeStart,r.chargeEnd,r.amount,detail);
  }
  const read=(rows:DailyCostReading[],through=cutoff)=>loadMoonshotProductEvidenceDays(db,'local',rows,through);
  return {db,sql,read,retain,get plans(){return plans;},get returnedProofs(){return returnedProofs;},[Symbol.dispose]:()=>sql.close()};
}

test('sparse Shanghai product evidence retains real local days and reconciled explicit zero only',async()=>{
  using f=fixture();
  const first=reading(1), withdrawn=reading(2), missing=reading(3), tampered=reading(4), crossPayer=reading(5);
  const disputed=reading(6), misfunded=reading(7), tooEarly=reading(8), empty=reading(9,'0');
  tooEarly.observedAt=new Date(Date.parse(tooEarly.observedAt)-1).toISOString();
  f.retain(first);
  f.retain(withdrawn);
  f.sql.prepare("UPDATE cost_records SET mapping_version='moonshot/empty_daily_bill',completeness='unknown',reported_cost=NULL WHERE reported_date=?").run(withdrawn.date);
  f.retain(missing,proof,'peer');
  f.retain(tampered,proof.replace('API · Text · Kimi','untrusted label'));
  f.retain(reading(5,'1.00001',other));
  f.retain(disputed);
  f.retain({...disputed,amount:'9'},null,'peer');
  f.retain(misfunded);
  f.retain(misfunded,proof.replaceAll('"cash":"1","voucher":"0.00001"','"cash":"0.00001","voucher":"1"'),'peer');
  f.retain(tooEarly);
  f.retain(empty,zero);
  const rows=[first,withdrawn,missing,tampered,crossPayer,disputed,misfunded,tooEarly,empty];
  assert.deepEqual(await f.read(rows),{state:'ready',days:[
    {date:first.date,observedAt:first.observedAt,products:[product]},
    {date:empty.date,observedAt:empty.observedAt,products:[]}
  ]});
  assert.ok(f.plans.some(p=>p.includes('USING INDEX moonshot_bill_peer_revision (source_record_key=? AND observed_at>? AND observed_at<?)')));
  assert.deepEqual(await loadMoonshotProductReceipts(f.db,'local',rows,cutoff),{state:'unavailable'});
});

test('a payer switch fences stale product evidence and a future switch respects the read cutoff',async()=>{
  using f=fixture();
  const rows=[reading(1),reading(2)];
  rows.forEach(r=>f.retain(r));
  f.sql.prepare('INSERT INTO moonshot_wallet_receipts VALUES (?,?,?,?,?,?)').run('local',1,other,'USD',rows[0]!.observedAt,rows[0]!.date);
  assert.equal((await f.read(rows)).state,'ready','a later local bill can establish the scoped payer after a legacy wallet');
  f.sql.prepare('UPDATE moonshot_wallet_receipts SET observed_at=?').run(cutoff);
  assert.deepEqual(await f.read(rows),{state:'unavailable'});
  f.sql.prepare('INSERT INTO moonshot_forecast_payers VALUES (?,?,?,?)').run('local',payer,'USD',rows[1]!.observedAt);
  assert.equal((await f.read(rows)).state,'ready','the confirmed organization supersedes the legacy wallet');
  f.sql.prepare('UPDATE moonshot_forecast_payers SET billing_account_key=?,observed_at=?').run(other,cutoff);
  assert.deepEqual(await f.read(rows),{state:'unavailable'});
  assert.equal((await f.read(rows,rows[1]!.observedAt)).state,'ready');
  assert.equal((await loadMoonshotProductReceipts(f.db,'local',rows,cutoff)).state,'ready');
});

test('sparse reads bound product count, bytes, peers and days before returning proof',async()=>{
  using f=fixture();
  const rows=Array.from({length:42},(_,i)=>reading(i+1));
  for(const r of rows.slice(1)) f.retain(r);
  for(const [count,padding] of [[90,0],[40,125]] as const) {
    const products=Array.from({length:count},(_,i)=>{
      const name='K'+String(i).padStart(3,'0')+'x'.repeat(padding);
      return {id:'product/API/Text/'+name,label:'API · Text · '+name,amount:i?'0':'1.00001',cash:i?'0':'1',voucher:i?'0':'0.00001'};
    });
    f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=?').run(JSON.stringify({cash:'1',voucher:'0.00001',products}));
    assert.equal((await f.read(rows.slice(0,2))).state,'ready');
    assert.deepEqual(await f.read(rows),{state:'too_many'});
    assert.equal(f.returnedProofs,0);
  }
  assert.deepEqual(await f.read([...rows,...rows]),{state:'too_many'});
  const r=rows[1]!;
  for(let i=0;i<257;i++){
    const id='additional-'+i;
    f.sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'moonshot','Sibling','connected','2026-01-01',0)").run(id);
    f.retain(r,null,id);
  }
  assert.deepEqual(await f.read([r]),{state:'too_many'});
  assert.equal(f.returnedProofs,0);
});
