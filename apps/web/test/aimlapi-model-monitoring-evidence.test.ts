import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { verifiedModelCharges } from '../src/lib/server/aimlapi-cost-evidence.ts';
import { aimlapiEvidenceCtes } from '../src/lib/server/aimlapi-cost-forecast.ts';
import { aimlapiModelWindowCtes, aimlapiModelSemantic, aimlapiMonitoredModelAmount,
  decodeAimlapiModelWindow } from '../src/lib/server/aimlapi-model-monitoring-evidence.ts';

const payer='a'.repeat(64), other='b'.repeat(64);
const now='2024-09-01T06:00:00.000Z';
const metric='aimlapi.daily_reported_model_cost';
const ref='https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions';
const midnight=(date:string)=>date+'T00:00:00.000Z';
const offset=(date:string,n:number)=>new Date(Date.parse(date)+n*86_400_000).toISOString().slice(0,10);
const through="'9999-12-31T23:59:59.999Z'";
const start='2024-08-03', end='2024-09-01';
const id='model/vendor%2Fchat';
const detail=(a:string)=>JSON.stringify([[id,a]]);
function fixture() {
  const sql=new DatabaseSync(':memory:');
  const dir=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name,dir),'utf8'));
  sql.limits.exprDepth=100;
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
  const base=(enabled:boolean)=>aimlapiEvidenceCtes(true,false,through,{
    positiveThrough:through,modelCharges:enabled ? verifiedModelCharges(through) : undefined});
  const query=()=>`WITH RECURSIVE ${base(true)}, ${aimlapiModelWindowCtes('?4')} SELECT modelSignature FROM aimlapi_model_window`;
  const read=()=>sql.prepare(query()).get('one',start,end,now)!.modelSignature as string;
  const days=()=>decodeAimlapiModelWindow(read(),now)!;
  return {sql,wallet,day,read,days,query,base,[Symbol.dispose]:()=>sql.close()};
}

test('monitoring records per-model positive, explicit zero, fully allocated zero, and unknown days',()=>{
  using f=fixture();f.wallet();
  f.day(start,'10',detail('0.000000000000000001'));
  f.day(offset(start,1),'10',detail('0'));
  f.day(offset(start,2),'10','[["model/other","10"]]');
  f.day(offset(start,3),'10','[["model/other","9.999999999999999999"]]');
  f.day(offset(start,4),'0','[]');
  f.day(offset(start,5),'0',null);
  const days=f.days();
  assert.equal(days.length,29);
  assert.deepEqual(days[0]?.resources,[{id,label:'vendor/chat',amount:'0.000000000000000001'}]);
  assert.deepEqual(days.slice(0,7).map(d=>aimlapiMonitoredModelAmount(d,id)),
    ['0.000000000000000001','0','0',null,'0',null,null]);
  assert.deepEqual(days.slice(0,7).map(d=>d.fullyAttributed),[false,false,true,false,true,false,false]);
  for (const invalid of ['[["model/b","0"],["model/a","0"]]','[["model/a","11"]]',
    '[["model/sk-secret","0"]]','[["model/a","0.00"]]','[["model/a","1"],["model/a","2"]]']) {
    f.day(start,'10',invalid);
    assert.equal(f.days()[0]?.amount,'10');
    assert.equal(aimlapiMonitoredModelAmount(f.days()[0],id),null);
  }
});

test('atomic model proof changes with corrections and future persisted peer conflicts while same-model semantic evidence survives receipt refresh',()=>{
  using f=fixture();f.wallet();f.wallet('peer');
  f.day(start,'10',detail('3'));
  const signature=f.read(),semantic=aimlapiModelSemantic(payer,0,id,f.days());
  const guard=f.sql.prepare(`WITH RECURSIVE ${f.base(true)}, ${aimlapiModelWindowCtes('?4')}
    SELECT 1 FROM aimlapi_model_window WHERE modelSignature=?5`);
  const matches=()=>!!guard.get('one',start,end,now,signature);
  assert.ok(matches());
  f.day(start,'10',detail('3'),now);
  assert.ok(!matches());
  assert.equal(aimlapiModelSemantic(payer,0,id,f.days()),semantic);
  assert.notEqual(aimlapiModelSemantic(other,0,id,f.days()),semantic);
  assert.notEqual(aimlapiModelSemantic(payer,1,id,f.days()),semantic);
  assert.notEqual(aimlapiModelSemantic(payer,0,'model/other',f.days()),semantic);
  f.day(start,'10',JSON.stringify([['model/other','7'],[id,'3']]),now);
  assert.equal(aimlapiModelSemantic(payer,0,id,f.days()),semantic);
  f.day(start,'10',detail('4'),now);
  assert.notEqual(aimlapiModelSemantic(payer,0,id,f.days()),semantic);
  const revised=f.read();
  const later='2024-09-02T00:00:00.000Z';
  f.day(start,'10',detail('8'),later,'peer',other);
  assert.equal(f.read(),revised);
  f.day(start,'10',detail('8'),later,'peer');
  assert.notEqual(f.read(),revised);assert.equal(f.days()[0]?.amount,'10');
  assert.equal(aimlapiMonitoredModelAmount(f.days()[0],id),null);
  f.wallet('peer',payer,1);assert.equal(f.read(),revised);
  f.day(start,'10',detail('8'),later);
  const future=f.read();assert.notEqual(future,revised);
  assert.equal(f.days()[0]?.amount,null);
  f.day(start,'10',detail('9'),later);
  assert.notEqual(f.read(),future);
});

test('model windows limit both encoded proof and tuples in SQLite and preserve the account-only path',()=>{
  using f=fixture();f.wallet();
  const write=(day:number,count:number,padding:(index:number)=>number=()=>0)=>f.day(offset(start,day),'0',
    JSON.stringify(Array.from({length:count},(_,i)=>['model/'+String(i).padStart(3,'0')+'x'.repeat(padding(i)),'0'])));
  for (let day=0;day<29;day++) write(day,day===0 ? 44 : 35); // 35 * 28 + 44 = 1,024
  assert.equal(f.days().flatMap(d=>d.resources??[]).length,1024);
  write(0,45);
  assert.equal(f.read(),'too_many');assert.equal(decodeAimlapiModelWindow(f.read(),now),null);
  for (let day=0;day<29;day++) write(day,20);
  const slots=29*20, space=65_536-Buffer.byteLength(f.read());
  const pad=(index:number)=>Math.floor(space/slots)+Number(index<space%slots);
  for (let day=0;day<29;day++) write(day,20,i=>pad(day*20+i));
  assert.equal(Buffer.byteLength(f.read()),65_536);
  write(0,20,i=>pad(i)+Number(i===0));
  assert.equal(f.read(),'too_many');
  const plans=f.sql.prepare('EXPLAIN QUERY PLAN '+f.query()).all('one',start,end,now).map(r=>String(r.detail));
  assert.ok(plans.some(p=>p.includes('aimlapi_model_cost_days_payer_day')),plans.join('\n'));
  assert.ok(plans.some(p=>p.includes('source_record_key=?')),plans.join('\n'));
  f.sql.exec('ALTER TABLE aimlapi_model_cost_days DROP COLUMN model_charges');
  assert.equal(f.sql.prepare(`WITH RECURSIVE ${f.base(false)} SELECT count(*) AS n FROM evidence`).get('one',start,end,now)?.n,29);
});
