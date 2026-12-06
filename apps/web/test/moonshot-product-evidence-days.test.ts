import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import type { DailyCostReading } from '../src/lib/server/daily-cost-evidence.ts';
import { loadMoonshotProductEvidenceDays, loadMoonshotProductReceipts } from '../src/lib/server/moonshot-product-receipts.ts';
import { loadMoonshotProductIncidentEvidence, loadMoonshotProductIncidentSnapshot, moonshotProductIncidentProofCtes, moonshotProductIncidentProofCurrent } from '../src/lib/server/moonshot-product-incident-evidence.ts';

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
  function execute(query:string,args:SQLInputValue[]) {
    plans=sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail));
    const results=sql.prepare(query).all(...args);
    returnedProofs=results.filter(r=>typeof r.proof==='string').length;
    return results;
  }
  const db={prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({
    all:()=>({results:execute(query,args)}),first:()=>execute(query,args)[0] ?? null
  })})} as unknown as D1Database;
  function retain(r:DailyCostReading,detail:string|null=proof,id='local') {
    const owner=JSON.parse(r.sourceRecordKey)[1];
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,
      grain,scope,completeness,observed_at) VALUES (?,?,'moonshot/1','provider_api',
        ?,?,?,?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,r.sourceRecordKey,`https://platform.kimi.${r.currency==='CNY'?'com':'ai'}/docs/admin-api/billing-daily-bills`,
        owner,r.currency,r.chargeStart,r.chargeEnd,r.date,r.amount,moonshotDailyCharge,r.observedAt);
    if(detail!==null) sql.prepare(`INSERT INTO moonshot_daily_product_receipts(connection_id,source_record_key,observed_at,
      billing_account_key,currency,reported_date,charge_period_start,charge_period_end,reported_cost,proof)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id,r.sourceRecordKey,r.observedAt,owner,r.currency,r.date,r.chargeStart,r.chargeEnd,r.amount,detail);
  }
  const read=(rows:DailyCostReading[],through=cutoff)=>loadMoonshotProductEvidenceDays(db,'local',rows,through);
  const incident=(r:DailyCostReading,through=cutoff,pinned?:string)=>loadMoonshotProductIncidentEvidence(
    db,'local',payer,r.currency,r.date,through,pinned);
  const snapshot=(r:DailyCostReading,pinned?:string)=>loadMoonshotProductIncidentSnapshot(db,'local',payer,r.currency,r.date,cutoff,pinned);
  const current=(r:DailyCostReading,snapshot:string|null)=>Boolean(sql.prepare(`WITH
    ${moonshotProductIncidentProofCtes('?1','?2','?3','?4','?5')}
    SELECT ${moonshotProductIncidentProofCurrent('?5')} AS accepted`).get('local',payer,r.currency,r.date,snapshot)?.accepted);
  return {db,sql,read,retain,incident,snapshot,current,get plans(){return plans;},get returnedProofs(){return returnedProofs;},[Symbol.dispose]:()=>sql.close()};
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

test('incident proof pins the local candidate, all eligible dates and explicit reconciled zero in the 29-day window',async()=>{
  using f=fixture();
  const excluded=reading(1),baseline=reading(2),gap=reading(10),malformed=reading(12),candidate=reading(30,'0');
  f.retain(excluded);
  f.retain(baseline);
  f.retain(gap,null);
  f.retain(malformed,proof.replace('API · Text · Kimi','other label'));
  f.retain(candidate,zero);
  const evidence=await f.incident(candidate,cutoff,candidate.observedAt);
  assert.ok(evidence);
  assert.deepEqual(evidence.days,[
    {date:baseline.date,observedAt:baseline.observedAt,products:[product]},
    {date:candidate.date,observedAt:candidate.observedAt,products:[]}
  ]);
  assert.ok(f.current(candidate,evidence.proof));
  for(const [field,value] of [['connection','peer'],['payer',other],['currency','CNY'],['date',baseline.date]] as const){
    assert.equal(f.current(candidate,JSON.stringify({...JSON.parse(evidence.proof),[field]:value})),false);
  }
  assert.equal(await f.incident(candidate,cutoff,cutoff),null);
  assert.equal(await f.incident(reading(31)),null);
  assert.ok(f.plans.some(plan=>plan.includes('USING INDEX moonshot_bill_observation')));
  assert.ok(f.plans.some(plan=>plan.includes('USING INDEX moonshot_bill_peer_revision')));
  f.retain(reading(35),null,'peer');
  assert.ok(f.current(candidate,evidence.proof));
  // A new local baseline was unavailable at the initial read; its absence cannot continue to authorize a write.
  const late={...reading(15,'0'),observedAt:'2026-12-03T01:00:00.000Z'};
  f.retain(late,zero);
  assert.equal((await f.incident(candidate))?.proof,evidence.proof);
  assert.equal(f.current(candidate,evidence.proof),false);
});

test('incident guards reject newer or simultaneous own and peer corrections on each funding axis and payer switches',async()=>{
  using f=fixture();
  const first=reading(2),candidate=reading(30);
  f.retain(first);
  f.retain(candidate);
  const evidence=await f.incident(candidate);
  assert.ok(evidence);
  const refund=proof.replaceAll('"cash":"1","voucher":"0.00001"','"cash":"0.00001","voucher":"1"');
  const future='2026-12-03T00:00:00.000Z';
  f.retain({...first,observedAt:future},refund,'peer');
  assert.equal((await f.incident(candidate))?.proof,evidence.proof,'initial read honors cutoff');
  assert.equal(f.current(candidate,evidence.proof),false);
  f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=? WHERE connection_id=?').run(proof,'peer');
  assert.ok(f.current(candidate,evidence.proof),'equivalent peer does not invalidate the evidence');
  f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=? WHERE connection_id=? AND reported_date=?').run(refund,'local',candidate.date);
  assert.equal(f.current(candidate,evidence.proof),false);
  f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=? WHERE connection_id=?').run(proof,'local');
  assert.ok(f.current(candidate,evidence.proof));
  f.sql.prepare('INSERT INTO moonshot_forecast_payers VALUES (?,?,?,?)').run('local',other,'USD',future);
  assert.equal(f.current(candidate,evidence.proof),false);
  assert.equal((await f.incident(candidate))?.proof,evidence.proof);
  f.sql.prepare('UPDATE moonshot_forecast_payers SET billing_account_key=?,currency=?').run(payer,'CNY');
  assert.equal(f.current(candidate,evidence.proof),false);
  f.sql.prepare('DELETE FROM moonshot_forecast_payers').run();
  f.retain({...reading(8,'0',other),observedAt:future},zero);
  assert.equal(f.current(candidate,evidence.proof),false,'a verified different local organization invalidates the window');
});

test('incident reads bound serialized proof and never return oversized funding partitions',async()=>{
  using f=fixture();
  const rows=Array.from({length:29},(_,i)=>reading(i+1));
  const products=Array.from({length:30},(_,i)=> {
    const name='K'+String(i).padStart(3,'0')+'a'.repeat(40);
    return {id:'product/API/Text/'+name,label:'API · Text · '+name,amount:i?'0':'1.00001',cash:i?'0':'1',voucher:i?'0':'0.00001'};
  });
  const large=JSON.stringify({cash:'1',voucher:'0.00001',products});
  for(const row of rows) f.retain(row,large);
  assert.ok(await f.incident(rows[0]!));
  assert.equal(await f.incident(rows.at(-1)!),null);
  assert.equal(f.returnedProofs,0);
});

test('a withdrawn day cannot reestablish the former regional payer after a conflicting wallet',async()=>{
  using f=fixture();
  const candidate=reading(30);
  f.retain(candidate);
  const evidence=await f.incident(candidate);
  assert.ok(evidence);
  const late={...reading(15),observedAt:'2026-12-01T10:00:00.000Z'};
  f.retain(late,null);
  f.sql.prepare("UPDATE cost_records SET mapping_version='moonshot/empty_daily_bill',completeness='unknown',reported_cost=NULL WHERE reported_date=?").run(late.date);
  f.sql.prepare('INSERT INTO moonshot_wallet_receipts VALUES (?,?,?,?,?,?)').run('local',1,other,'USD','2026-11-15T11:00:00.000Z',candidate.date);
  assert.equal(await f.incident(candidate),null);
  assert.equal(f.current(candidate,evidence.proof),false);
});

test('a verified mainland partition preserves CNY, five-decimal amounts and regional peer isolation',async()=>{
  using f=fixture();
  const candidate={...reading(30),currency:'CNY'};
  f.retain(candidate);
  f.retain({...candidate,currency:'USD',amount:'9'},null,'peer');
  const evidence=await f.incident(candidate);
  assert.ok(evidence);
  assert.deepEqual(evidence.days[0]?.products,[product]);
  assert.ok(f.current(candidate,evidence.proof));
  assert.equal(await f.incident({...candidate,currency:'USD'}),null);
});

test('account-only guards compare absence and native-rejected candidate proof to the current partition',async()=>{
  using f=fixture();
  const candidate=reading(30);
  f.retain(candidate);
  f.retain(candidate,null,'peer');
  const absent=await f.snapshot(candidate,candidate.observedAt);
  assert.deepEqual(absent,{proof:null,evidence:null});
  assert.ok(f.current(candidate,absent.proof));
  f.sql.prepare('DELETE FROM cost_records WHERE connection_id=?').run('peer');
  assert.equal(f.current(candidate,absent.proof),false,'removing the conflicting peer permits product assessment');
  const mismatch=await f.snapshot(candidate,cutoff);
  assert.ok(mismatch.proof);
  assert.equal(mismatch.evidence,null);
  assert.ok(f.current(candidate,mismatch.proof));
  f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=? WHERE connection_id=?').run(proof.replace('API · Text · Kimi','wrong label'),'local');
  assert.equal(f.current(candidate,mismatch.proof),false);
  const malformed=await f.snapshot(candidate);
  assert.ok(malformed.proof);
  assert.equal(malformed.evidence,null);
  assert.ok(f.current(candidate,malformed.proof));
  f.sql.prepare('UPDATE moonshot_daily_product_receipts SET proof=? WHERE connection_id=?').run(proof,'local');
  assert.equal(f.current(candidate,malformed.proof),false);
  const repaired=await f.snapshot(candidate);
  assert.equal(repaired.proof,repaired.evidence?.proof);
  assert.ok(repaired.evidence);
});
