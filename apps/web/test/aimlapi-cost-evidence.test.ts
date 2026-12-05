import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import type { CostChangeWindows } from '../../../packages/pricing/src/cost-changes.ts';
import { loadAimlapiCostEvidence, loadAimlapiPostedCostEvidence } from '../src/lib/server/aimlapi-cost-evidence.ts';

const payer='a'.repeat(64), other='b'.repeat(64);
const now='2024-09-01T06:00:00.000Z';
const metric='aimlapi.daily_reported_model_cost';
const ref='https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions';
const midnight=(date:string)=>date+'T00:00:00.000Z';
const offset=(date:string,n:number)=>new Date(Date.parse(date)+n*86_400_000).toISOString().slice(0,10);
const split:CostChangeWindows={previous:{start:'2024-02-29',end:'2024-03-01'},current:{start:'2024-03-31',end:'2024-04-01'}};
const months:CostChangeWindows={previous:{start:'2024-07-01',end:'2024-08-01'},current:{start:'2024-08-01',end:'2024-09-01'}};
const first=split.previous.start,last=split.current.start;
const detail=JSON.stringify([['model/vendor%2Fchat','4'],['model/vendor%2Fplus','7']]);

function fixture() {
  const sql=new DatabaseSync(':memory:');
  const dir=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,dir),'utf8'));
  sql.limits.exprDepth=100;
  const replies:string[]=[];
  const db={prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({all:async()=>{
    const results=sql.prepare(query).all(...args);
    replies.push(JSON.stringify(results));
    return {results};
  }})})} as unknown as D1Database;
  function wallet(id='one',key=payer,generation=0) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,last_attempt_at,last_collected_at,collection_sources)
      VALUES (?,'aimlapi',?,'connected',?,'2024-01-01',0,?,?,?) ON CONFLICT(id) DO UPDATE SET generation=excluded.generation`)
      .run(id,id,generation,Date.parse(now),now,JSON.stringify([{id:'aimlapi-wallet',status:'available'}]));
    sql.prepare(`INSERT OR REPLACE INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,
      collected_at,posting_date) VALUES (?,?,?,?,?,'2024-08-31')`).run(id,generation,key,now,now);
    sql.prepare(`INSERT OR REPLACE INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account','aimlapi.wallet_balance','balance','700','money','USD','api','actual','account','complete',?)`).run(id,now);
  }
  function day(date:string,amount:string|null,models:string|null,at=midnight(offset(date,1)),id='one',key=payer,generation=0) {
    sql.prepare('INSERT OR REPLACE INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount,model_charges) VALUES (?,?,?,?,?,?,?)')
      .run(id,generation,key,date,at,amount,models);
    if (amount!==null) sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
      billing_account_key,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,'USD',?,?,?,?,?,?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metric,key,date]),ref,key,date,midnight(date),midnight(offset(date,1)),amount,metric,at);
  }
  function rule(projectId:string,projectName:string,weightBps:number,from:string,until:string|null=null,id='one') {
    sql.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
      VALUES (?,?,?,?,?,?)`).run(id,projectId,projectName,weightBps,from,until);
  }
  const read=(windows=split,models=true,id?:string)=>loadAimlapiCostEvidence(db,windows,now,id,models);
  return {sql,db,wallet,day,rule,read,replies,[Symbol.dispose]:()=>sql.close()};
}

test('two separate UTC windows select exact confirmed amounts and named model residual inputs',async()=>{
  using f=fixture();
  f.wallet();f.day(first,'0','[]');f.day('2024-03-01','999',null);f.day(last,'12',detail);
  const result=await f.read();
  assert.deepEqual(result.connection,{id:'one',label:'one'});
  assert.deepEqual(result.currencies,['USD']);
  assert.equal(result.state,'ready');
  assert.equal(result.modelCoverage,'complete');
  assert.deepEqual(result.rows.map(r=>[r.date,r.amount,r.resources]),[
    [first,'0',[]],[last,'12',[{id:'model/vendor%2Fchat',label:'vendor/chat',amount:'4'},
      {id:'model/vendor%2Fplus',label:'vendor/plus',amount:'7'}]]]);
  assert.deepEqual(result.rows[0],{date:first,amount:'0',currency:'USD',observedAt:midnight('2024-03-01'),chargeStart:midnight(first),
    chargeEnd:midnight('2024-03-01'),sourceRecordKey:JSON.stringify([metric,payer,first]),projects:[],resources:[]});
  assert.equal(f.replies.length,1);

  // Overview must also run against a receipt schema without the optional breakdown column.
  f.sql.exec('ALTER TABLE aimlapi_model_cost_days DROP COLUMN model_charges');
  const totals=await f.read(split,false);
  assert.deepEqual(totals.rows.map(r=>[r.date,r.amount]),[[first,'0'],[last,'12']]);
  assert.ok(!('modelCoverage' in totals));
  assert.ok(totals.rows.every(r=>!('resources' in r)));
});

test('selection returns USD gaps for one active connection without valid payer, generation or ledger',async()=>{
  using f=fixture();
  assert.equal((await f.read()).state,'no_connection');
  f.wallet();f.wallet('peer');
  assert.equal((await f.read()).state,'ambiguous_scope');
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='peer'");
  assert.equal((await f.read(split,true,'peer')).state,'no_connection');
  f.day(first,'0.00000000000000000001','[]');f.day(last,'0','[]','2024-09-02T00:00:00.000Z');
  const available=await f.read();
  assert.deepEqual(available.rows.map(r=>r.amount),['0.00000000000000000001']);
  assert.equal(available.modelCoverage,'unavailable');
  assert.ok(available.rows.every(r=>!('resources' in r)));
  for (const mutation of ["UPDATE connections SET generation=1 WHERE id='one'",
    "UPDATE cost_records SET reported_cost='24'","UPDATE cost_records SET source_type='manual'",
    "DELETE FROM metric_current","DELETE FROM aimlapi_wallet_forecast_receipts"]) {
    f.sql.exec('SAVEPOINT altered');f.sql.exec(mutation);
    const report=await f.read();
    assert.equal(report.state,'ready');assert.deepEqual(report.currencies,['USD']);assert.deepEqual(report.rows,[]);
    f.sql.exec('ROLLBACK TO altered; RELEASE altered');
  }
});

test('model receipts must use sorted unique canonical IDs and exact nonnegative amounts bounded by the selected charge',async()=>{
  using f=fixture();f.wallet();f.day(first,'4.00000000000000000001','[]');
  for (const bad of [null,'[0]','[["model/a","4","extra"]]','[["model/a","4"],["model/a","0"]]',
    '[["model/b","0"],["model/a","0"]]','[["model/vendor%2fchat","1"]]','[["model/a%","1"]]',
    '[["model/sk-secret","1"]]','[["model/a%0A","1"]]','[["model/a%E2%80%A8","1"]]',
    JSON.stringify([['model/a','1\n']]),'[["model/a","0.10"]]','[["model/a",-1]]','[["model/a","-1"]]',
    '[["model/a","4"],["model/b","0.00000000000000000002"]]']) {
    f.day(last,'4.00000000000000000001',bad);
    const r=await f.read();
    assert.equal(r.rows.length,2);assert.equal(r.modelCoverage,'unavailable',bad??'null');
    assert.ok(r.rows.every(day=>!('resources' in day)));
  }
  // Even a damaged stored JSON value must leave both independently verified totals usable.
  f.sql.exec('PRAGMA ignore_check_constraints=ON');
  for (const damaged of ['[', ' '.repeat(17_000)+'[]']) {
    f.day(last,'4',damaged);
    const r=await f.read();
    assert.equal(r.rows.length,2);assert.equal(r.modelCoverage,'unavailable');
  }
  f.day(last,'4.00000000000000000001','[["model/a","4"],["model/b","0.00000000000000000001"]]');
  assert.equal((await f.read()).modelCoverage,'complete');
});

test('same-payer peers can veto a selected receipt or its breakdown, never supply a missing model day',async()=>{
  using f=fixture();f.wallet();f.wallet('peer');
  f.day(first,'12',detail);f.day(last,'12',detail);
  const read=()=>f.read(split,true,'one');
  for (const at of [midnight('2024-04-01'),now]) {
    f.day(last,'12','[]',at,'peer');
    const conflict=await read();
    assert.equal(conflict.modelCoverage,'unavailable');assert.equal(conflict.rows.length,2);
    assert.ok(conflict.rows.every(day=>!('resources' in day)));
    f.day(last,'12',detail,at,'peer');
    assert.equal((await read()).modelCoverage,'complete');
  }
  f.day(last,'12',null,now,'peer');
  assert.equal((await read()).modelCoverage,'complete');
  f.day(last,'12','[]',now,'peer');
  f.sql.exec("UPDATE cost_records SET observed_at='2024-08-01T01:00:00.000Z' WHERE connection_id='peer'");
  assert.equal((await read()).modelCoverage,'complete');
  f.day(last,'12',detail,now,'peer');
  f.day(last,'12',null);
  assert.equal((await read()).modelCoverage,'unavailable');
  f.day(last,'12',detail,now);f.day(last,'12','[]',midnight('2024-04-01'),'peer');
  assert.equal((await read()).modelCoverage,'complete');
  f.day(last,'12','[]',now,'peer',other);
  assert.equal((await read()).modelCoverage,'complete');
  f.day(last,'12','[]','2024-09-02T00:00:00.000Z','peer');
  assert.equal((await read()).modelCoverage,'complete');
  f.day(last,'13','[]',now,'peer');assert.deepEqual((await read()).rows.map(r=>r.date),[first]);
  f.day(last,null,null,now,'peer');assert.deepEqual((await read()).rows.map(r=>r.date),[first]);
  f.wallet('peer',payer,1);assert.equal((await read()).modelCoverage,'complete');
});

test('two complete 31-day months accept 1,024 model tuples and cap both tuple count and raw bytes inside D1',async()=>{
  using f=fixture();f.wallet();
  const tupleDay=(count:number,suffix='')=>JSON.stringify(Array.from({length:count},(_,i)=>['model/model'+String(i).padStart(3,'0')+suffix,'0']));
  const small=tupleDay(16);
  for (let i=0;i<62;i++) f.day(offset('2024-07-01',i),'0',i<32 ? tupleDay(17) : small);
  const complete=await f.read(months);
  assert.equal(complete.rows.length,62);assert.equal(complete.modelCoverage,'complete');
  assert.equal(complete.rows.flatMap(r=>r.resources??[]).length,1024);
  for (const large of [tupleDay(18),tupleDay(17,'x'.repeat(100))]) {
    const byBytes=large.length>1000;
    const n=byBytes ? 62 : 1;
    for (let i=0;i<n;i++) f.day(offset('2024-07-01',i),'0',byBytes && i>=32 ? tupleDay(16,'x'.repeat(100)) : large);
    const r=await f.read(months);
    assert.equal(r.rows.length,62);assert.equal(r.modelCoverage,'too_many');
    assert.ok(r.rows.every(day=>!('resources' in day)));
    assert.ok(!f.replies.at(-1)!.includes('model/model'));
  }
});

test('posted cost selects one connection across a UTC month boundary and keeps saved zero charges',async()=>{
  using f=fixture();
  f.wallet();f.wallet('peer',other);
  f.day('2024-03-30','99',detail);
  f.day('2024-03-31','0','[]');
  f.day('2024-04-01','12',detail);
  f.day('2024-04-02','99',detail);
  f.day('2024-04-01','90',null,now,'peer',other);
  const report=await loadAimlapiPostedCostEvidence(f.db,'2024-03-31','2024-04-02',now,{connectionId:'one'});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.connection,{id:'one',label:'one'});
  assert.deepEqual(report.currencies,['USD']);
  assert.deepEqual(report.rows.map(r=>[r.date,r.amount,r.projects]),[['2024-03-31','0',[]],['2024-04-01','12',[]]]);
  assert.equal(f.replies.length,1);
  assert.doesNotMatch(f.replies[0]!,/model\/vendor/);
  assert.equal((await loadAimlapiPostedCostEvidence(f.db,'2024-03-31','2024-04-02',now)).state,'ambiguous_scope');
  assert.equal((await loadAimlapiPostedCostEvidence(f.db,'2024-03-31','2024-04-02',now,{connectionId:'missing'})).state,'no_connection');
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='one'");
  assert.equal((await loadAimlapiPostedCostEvidence(f.db,'2024-03-31','2024-04-02',now,{connectionId:'one'})).state,'no_connection');
});

test('posted project rules use the last UTC millisecond of each charge day and bound overlapping rules',async()=>{
  using f=fixture();f.wallet();
  const start='2024-03-31', end='2024-04-03';
  for (const date of [start,'2024-04-01','2024-04-02']) f.day(date,'12',detail,now);
  f.rule('chosen','Expired title',1000,midnight(start),'2024-03-31T23:59:59.999Z');
  f.rule('chosen','Previous title',2500,'2024-03-31T23:59:59.999Z',midnight('2024-04-01'));
  f.rule('chosen','Current title',3750,midnight('2024-04-01'),midnight('2024-04-02'));
  f.rule('chosen','Future title',1000,midnight(end));
  f.rule('unrelated','Unrelated title',5000,midnight(start));
  const read=()=>loadAimlapiPostedCostEvidence(f.db,start,end,now,{connectionId:'one',projectId:'chosen'});
  const report=await read();
  assert.deepEqual(report.rows.map(r=>r.projects),[
    [{projectId:'chosen',projectName:'Previous title',weightBps:2500}],
    [{projectId:'chosen',projectName:'Current title',weightBps:3750}], []
  ]);
  assert.equal(f.replies.length,1);
  assert.doesNotMatch(f.replies[0]!,/Unrelated title|Expired title|Future title|model\/vendor/);
  for (const label of ['Overlap one','Overlap two']) {
    f.rule('chosen',label,1000,midnight('2024-04-01'),midnight('2024-04-02'));
  }
  const overlap=await read();
  assert.deepEqual(overlap.rows.map(r=>[r.amount,r.projects.length]),[['12',1],['12',2],['12',0]]);
});

test('posted project duplicate detection requires the exact charge key while account proof follows peer conflicts',async()=>{
  using f=fixture();f.wallet();f.wallet('peer');
  const date='2024-04-01', end='2024-04-02';
  f.rule('chosen','Selected project',2500,midnight(date));
  f.day(date,'12',null,midnight(end));
  f.day(date,'4',null,now,'one',other);
  f.day(date,'5',null,now,'peer',other);
  const read=()=>loadAimlapiPostedCostEvidence(f.db,date,end,now,{connectionId:'one',projectId:'chosen'});
  assert.deepEqual((await read()).rows.map(r=>[r.amount,r.projects.length]),[['12',1]]);
  f.day(date,'12',null,now,'peer');
  assert.deepEqual((await read()).rows.map(r=>[r.amount,r.projects.length]),[['12',0]]);
  f.day(date,'13',null,now,'peer');
  assert.deepEqual((await read()).rows,[]);
  f.day(date,null,null,now,'peer');
  assert.deepEqual((await read()).rows,[]);
  f.wallet('peer',payer,1);
  assert.deepEqual((await read()).rows.map(r=>[r.amount,r.projects.length]),[['12',0]]);
  f.sql.exec("DELETE FROM aimlapi_model_cost_days WHERE connection_id='peer'");
  assert.deepEqual((await read()).rows,[]);
  f.wallet('peer',other,1);
  assert.deepEqual((await read()).rows.map(r=>[r.amount,r.projects.length]),[['12',0]]);
});

test('posted cost withholds missing or revoked selected receipts even with a complete peer day',async()=>{
  using f=fixture();f.wallet();f.wallet('peer');
  const date='2024-04-01', end='2024-04-02';
  f.day(date,'12',null);
  f.day(date,'12',null,now,'peer');
  const read=()=>loadAimlapiPostedCostEvidence(f.db,date,end,now,{connectionId:'one'});
  assert.deepEqual((await read()).rows.map(r=>r.amount),['12']);
  for (const mutation of [
    "DELETE FROM aimlapi_model_cost_days WHERE connection_id='one'",
    "UPDATE aimlapi_model_cost_days SET amount=NULL WHERE connection_id='one'",
    "UPDATE aimlapi_model_cost_days SET generation=1 WHERE connection_id='one'",
    "UPDATE cost_records SET reported_cost='13' WHERE connection_id='one'",
    "DELETE FROM cost_records WHERE connection_id='one'"
  ]) {
    f.sql.exec('SAVEPOINT altered');f.sql.exec(mutation);
    assert.deepEqual((await read()).rows,[],mutation);
    f.sql.exec('ROLLBACK TO altered; RELEASE altered');
  }
  f.wallet('one',other);
  assert.deepEqual((await read()).rows,[]);
});

test('unscoped posted cost retains the 62-day evidence limit for scheduled reports',async()=>{
  using f=fixture();f.wallet();
  for (let n=0;n<62;n++) f.day(offset('2024-07-01',n),'0',null);
  assert.equal((await loadAimlapiPostedCostEvidence(f.db,'2024-07-01','2024-09-01',now)).rows.length,62);
  assert.equal(f.replies.length,1);
  await assert.rejects(loadAimlapiPostedCostEvidence(f.db,'2024-07-01','2024-09-02',now),RangeError);
});
