import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import { loadMoonshotBudgetEvidence, moonshotBudgetMonth, previousMoonshotBudgetMonth,
  moonshotBudgetProofCtes, moonshotBudgetProofCurrent } from '../src/lib/server/moonshot-budget-evidence.ts';

const payer='b'.repeat(64);
const asOf='2026-12-02T23:00:00.000Z';
function fixture() {
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sql.limits.exprDepth=100;
  const plans:string[]=[];
  const db={prepare:(query:string)=>({bind:(...args:SQLInputValue[])=>({all:()=>{
    plans.push(sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>row.detail).join('\n'));
    return {results:sql.prepare(query).all(...args)};
  }})}),batch:(commands:{all:()=>unknown}[])=>commands.map(command=>command.all())} as unknown as D1Database;
  sql.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('one','moonshot','A','connected','2026-01-01',0),('two','moonshot','B','paused','2026-01-01',0),('other','openai','C','connected','2026-01-01',0)");
  function receipt(date:string,amount:string|null,options:{id?:string;currency?:'USD'|'CNY';payer?:string;observed?:string}={}) {
    const account=options.payer ?? payer,currency=options.currency ?? 'USD';
    const {periodStart,periodEnd,readyAt}=moonshotReportingDay(date);
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,
      grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(options.id ?? 'one',JSON.stringify([moonshotDailyCharge,account,date]),amount===null?'moonshot/empty_daily_bill':'moonshot/1',
        'https://platform.kimi.'+(currency==='USD'?'ai':'com')+'/docs/admin-api/billing-daily-bills',account,currency,
        periodStart,periodEnd,date,amount,moonshotDailyCharge,amount===null?'unknown':'complete',options.observed ?? readyAt);
  }
  const own=async(at=asOf,closed?:string)=>(await loadMoonshotBudgetEvidence(db,new Date(at),['one'],closed)).get('one')!;
  const valid=(proof:string)=>sql.prepare(`WITH ${moonshotBudgetProofCtes("'one'",'?1')} SELECT ${moonshotBudgetProofCurrent('?1')} AS ok`).get(proof)?.ok===1;
  return {db,sql,plans,receipt,own,valid,[Symbol.dispose]:()=>sql.close()};
}

test('Shanghai midnight changes the monthly rule before the prior final bill opens at 07:00',()=>{
  const rollover=new Date('2026-11-30T16:00:00.000Z');
  assert.deepEqual(moonshotBudgetMonth(rollover),{periodStart:rollover.toISOString(),periodEnd:'2026-12-31T16:00:00.000Z',
    through:rollover.toISOString(),validUntil:'2026-11-30T23:00:00.000Z'});
  const before=new Date('2026-11-30T22:59:59.999Z');
  assert.equal(previousMoonshotBudgetMonth(before).through,'2026-11-29T16:00:00.000Z');
  assert.equal(previousMoonshotBudgetMonth(new Date(+before+1)).through,rollover.toISOString());
  assert.equal(moonshotBudgetMonth(new Date('2026-12-31T15:59:59Z')).validUntil,'2026-12-31T16:00:00.000Z');
  assert.equal(moonshotBudgetMonth(new Date('2024-02-29T16:00:00Z')).periodEnd,'2024-03-31T16:00:00.000Z');
});

for (const currency of ['CNY','USD'] as const) test(currency+' requires a verified own bill for every published day and sums exact native decimals',async()=>{
  using f=fixture();
  f.receipt('2026-12-01','92233720368547.75807',{currency});
  f.receipt('2026-12-02','0.00001',{currency});
  f.receipt('2026-12-03','999',{currency});
  f.receipt('2026-12-02','0',{id:'other',currency});
  const scope=await f.own();
  assert.equal(scope.payer,payer); assert.equal(scope.currency,currency);
  assert.equal(scope.available,true);
  assert.deepEqual(scope.assessment,{amount:'92233720368547.75808',observedAt:asOf,
    lastDay:{periodStart:'2026-12-01T16:00:00.000Z',periodEnd:'2026-12-02T16:00:00.000Z',amount:'0.00001'}});
  assert.ok(f.valid(scope.proof));
  assert.match(f.plans[0]!,/SEARCH m USING (?:COVERING )?INDEX moonshot_bill_observation/);
  assert.match(f.plans[0]!,/SEARCH peer USING (?:COVERING )?INDEX moonshot_bill_peer_revision/);
  f.receipt('2026-12-01','0',{currency}); f.receipt('2026-12-02','0',{currency});
  assert.equal((await f.own()).assessment?.amount,'0');
  assert.equal(f.valid(scope.proof),false);
  for (const invalid of [null,'-1','1e2','00','1.000001','92233720368547.75808']) {
    f.receipt('2026-12-02',invalid,{currency});
    assert.equal((await f.own()).assessment,null,String(invalid));
  }
  f.sql.exec("DELETE FROM cost_records WHERE reported_date='2026-12-02'");
  assert.equal((await f.own()).assessment,null);
  assert.equal((await f.own('2026-12-02T22:59:59.999Z')).assessment?.amount,'0');
});

test('same-payer verified peers may veto an own date but never fill a gap or establish a budget',async()=>{
  using f=fixture();
  f.receipt('2026-12-01','3'); f.receipt('2026-12-02','0');
  const initial=await f.own();
  f.receipt('2026-12-01','invalid',{id:'two'});
  assert.ok(f.valid(initial.proof));
  f.receipt('2026-12-01',null,{id:'two',observed:'2026-12-03T00:00:00.000Z'});
  assert.equal(f.valid(initial.proof),false);
  const disputed=await f.own('2026-12-03T01:00:00.000Z');
  assert.equal(disputed.assessment,null); assert.equal(disputed.available,true);
  f.receipt('2026-12-01','3',{id:'two',observed:'2026-12-03T02:00:00.000Z'});
  assert.equal(f.valid(disputed.proof),false);
  assert.equal((await f.own('2026-12-03T02:00:00.000Z')).assessment?.amount,'3');
  f.sql.exec("DELETE FROM cost_records WHERE connection_id='one'");
  const own=await f.own();
  assert.equal(own.available,false); assert.equal(own.assessment,null);
});

test('issued payer changes, mixed regional bills and inference snapshots fail closed',async()=>{
  using f=fixture();
  f.receipt('2026-12-01','3'); f.receipt('2026-12-02','4');
  const initial=await f.own();
  f.sql.prepare('INSERT INTO moonshot_forecast_payers VALUES (?,?,?,?)').run('one','a'.repeat(64),'USD',asOf);
  assert.equal(f.valid(initial.proof),false);
  assert.equal((await f.own()).available,false);
  f.sql.exec('DELETE FROM moonshot_forecast_payers');
  f.receipt('2026-12-01',null,{payer:'a'.repeat(64),currency:'CNY'});
  assert.equal((await f.own()).assessment,null); assert.equal((await f.own()).available,false);
  f.sql.prepare("DELETE FROM cost_records WHERE billing_account_key<>?").run(payer);
  f.receipt('2026-12-01','3',{currency:'CNY'});
  assert.equal((await f.own()).available,false);
  f.receipt('2026-12-01','3');
  f.sql.prepare('UPDATE connections SET collection_sources=? WHERE id=?').run(JSON.stringify([{id:'moonshot-inference-balance',status:'available'}]),'one');
  assert.equal(f.valid(initial.proof),false);
  assert.equal((await f.own()).available,false);
});

test('the latest recent organization bill retains capability across Shanghai month rollover, previous month closes only at publication',async()=>{
  using f=fixture();
  const before='2026-11-30T22:59:59.999Z', ready='2026-11-30T23:00:00.000Z';
  for (let i=1;i<=30;i++) f.receipt('2026-11-'+String(i).padStart(2,'0'),'1');
  const current=await f.own(before);
  assert.equal(current.available,true); assert.equal(current.assessment,null);
  const start=previousMoonshotBudgetMonth(new Date(before)).periodStart;
  assert.equal((await f.own(before,start)).assessment,null);
  assert.equal((await f.own(ready,start)).assessment?.amount,'30');
  const all=await loadMoonshotBudgetEvidence(f.db,new Date(ready));
  assert.deepEqual([...all.keys()],['one','two']); assert.equal(all.get('two')!.available,false);
  assert.equal(all.get('two')!.paused,true);
});

test('raw account and peer limits fail closed and their proofs recover when bounded input returns',async()=>{
  using f=fixture();
  f.receipt('2026-12-01','1'); f.receipt('2026-12-02','0');
  const initial=await f.own();
  f.sql.exec('SAVEPOINT excess_own');
  for (let i=0;i<511;i++) f.receipt('2026-12-01','7',{payer:i.toString(16).padStart(64,'0')});
  const overflow=await f.own();
  assert.equal(f.valid(initial.proof),false); assert.ok(f.valid(overflow.proof));
  assert.equal(overflow.available,false); assert.equal(overflow.assessment,null);
  assert.ok(overflow.proof.length<1024);
  f.sql.exec('ROLLBACK TO excess_own; RELEASE excess_own');
  assert.equal(f.valid(overflow.proof),false); assert.ok(f.valid(initial.proof));

  const connect=f.sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'moonshot','Peer','connected','2026-01-01',0)`);
  for (let i=0;i<200;i++) {
    const id='peer-'+i;
    connect.run(id);
    f.receipt('2026-12-01','1',{id});
  }
  const peerOverflow=await f.own();
  assert.equal(f.valid(initial.proof),false); assert.ok(f.valid(peerOverflow.proof));
  assert.equal(peerOverflow.available,false); assert.equal(peerOverflow.assessment,null);
  assert.equal((await loadMoonshotBudgetEvidence(f.db,new Date(asOf))).size,0);
  f.sql.exec("DELETE FROM connections WHERE id='peer-199'");
  assert.equal(f.valid(peerOverflow.proof),false); assert.ok(f.valid(initial.proof));
});

test('newer organization identity without any new bill survives in the scope and vetoes a retained native grant',async()=>{
  using f=fixture();
  f.receipt('2026-12-01','1'); f.receipt('2026-12-02','0');
  const base=await f.own(), changed='c'.repeat(64);
  f.sql.prepare('INSERT INTO moonshot_wallet_receipts VALUES (?,1,?,?,?,?)').run('one',changed,'CNY',asOf,'2026-12-02');
  const wallet=await f.own();
  assert.deepEqual([wallet.payer,wallet.currency,wallet.available,wallet.assessment],[changed,'CNY',false,null]);
  assert.equal(f.valid(base.proof),false); assert.ok(f.valid(wallet.proof));
  f.sql.prepare('INSERT INTO moonshot_forecast_payers VALUES (?,?,?,?)').run('one',payer,'USD',asOf);
  const restored=await f.own();
  assert.equal(f.valid(wallet.proof),false); assert.equal(restored.assessment?.amount,'1');
  f.sql.prepare('UPDATE moonshot_forecast_payers SET billing_account_key=?,currency=?').run(changed,'CNY');
  const replaced=await f.own();
  assert.deepEqual([replaced.payer,replaced.currency,replaced.available,replaced.assessment],[changed,'CNY',false,null]);
  f.sql.exec('DELETE FROM cost_records');
  const empty=await f.own();
  assert.deepEqual([empty.payer,empty.currency,empty.available,empty.assessment],[changed,'CNY',false,null]);
});

test('a malformed legacy identity cannot name a replacement payer or authorize native amounts',async()=>{
  using f=fixture();
  f.receipt('2026-12-01','1'); f.receipt('2026-12-02','0');
  f.sql.prepare('INSERT INTO moonshot_wallet_receipts VALUES (?,1,?,?,?,?)').run('one','broken','USD',asOf,'2026-12-02');
  const malformed=await f.own();
  assert.deepEqual([malformed.payer,malformed.currency,malformed.available,malformed.assessment],[null,null,false,null]);
  assert.ok(f.valid(malformed.proof));
});
