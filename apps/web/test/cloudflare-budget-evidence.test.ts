import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { cloudflareBudgetKey,cloudflareBudgetProofCurrent,loadCloudflareBudgetEvidence,
  type CloudflareBudgetProof,type CloudflareBudgetReceipt } from '../src/lib/server/cloudflare-budget-evidence.ts';

const start = '2026-12-01T00:00:00.000Z';
const at = '2026-12-03T06:00:00.000Z';
const first = '2026-12-01';
const second = '2026-12-02';
const names = {total:'cloudflare.daily_billed_usage_cost', workers:'cloudflare.daily_workers_billed_usage_cost',
  r2:'cloudflare.daily_r2_billed_usage_cost',other:'cloudflare.daily_other_billed_usage_cost'};
const line = (name:keyof typeof names,amount:string|null,currency='USD',anchor=start) => [currency,names[name],amount,anchor,false];
const key = (name:keyof typeof names,currency='USD') => cloudflareBudgetKey(names[name],currency);
const receipt = (date:string,lines:unknown,observedAt=at,account:string|null='payer'):CloudflareBudgetReceipt =>
  ({date,charges:JSON.stringify(lines),observedAt,account});

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.limits.exprDepth = 100;
  sql.exec(`CREATE TABLE connections (id TEXT PRIMARY KEY,provider_id TEXT,label TEXT);
    CREATE TABLE cloudflare_daily_billing_receipts (connection_id TEXT,charge_date TEXT,observed_at TEXT,
      billing_account_key TEXT,charges TEXT,PRIMARY KEY(connection_id,charge_date)) WITHOUT ROWID;
    CREATE INDEX peer_idx ON cloudflare_daily_billing_receipts(billing_account_key,charge_date,observed_at);
    INSERT INTO connections VALUES ('own','cloudflare','A'),('peer','cloudflare','B'),('noise','openai','C');`);
  let reads = 0;
  const db = {prepare(query:string) {
    return {bind(...args:SQLInputValue[]) {return {all() {reads++;return {results:sql.prepare(query).all(...args)};}};}};
  }} as unknown as D1Database;
  const put = (row:CloudflareBudgetReceipt,id='own') => sql.prepare('INSERT OR REPLACE INTO cloudflare_daily_billing_receipts VALUES (?,?,?,?,?)')
    .run(id,row.date,row.observedAt,row.account,row.charges);
  const load = (now=at,ids?:string[],pending?:{connectionId:string;receipt:CloudflareBudgetReceipt}) =>
    loadCloudflareBudgetEvidence(db,new Date(now),ids,pending);
  const scope = async(now=at,pending?:{connectionId:string;receipt:CloudflareBudgetReceipt}) => (await load(now,['own'],pending)).get('own')!;
  const valid = (proof:CloudflareBudgetProof,currency='USD') => sql.prepare('SELECT '+cloudflareBudgetProofCurrent('?1',"'own'",'?2')+' AS valid')
    .get(JSON.stringify(proof),currency)?.valid === 1;
  return {sql,put,load,scope,valid,reads:()=>reads,[Symbol.dispose]:()=>sql.close()};
}

test('one bounded native receipt read covers requested connections and closed dates, even for multiple budget metrics',async()=>{
  using f = fixture();
  f.put(receipt(first,[line('workers','3.000000000000000001'),line('other','-2'),line('total','-4','EUR')]));
  f.put(receipt(second,[line('workers','0'),line('other','1'),line('total','0','EUR')]));
  f.put(receipt('2026-11-30',[line('total','999')]));
  f.put(receipt('2026-12-03',[line('total','999')]));
  assert.equal((await f.load(at,[])).size,0);
  assert.equal(f.reads(),0);
  const scopes = await f.load();
  assert.deepEqual([...scopes.keys()].sort(),['own','peer']);
  assert.equal(f.reads(),1);
  const s = scopes.get('own')!;
  assert.deepEqual([s.periodStart,s.periodEnd,s.through,s.latestReceiptAt],[start,'2027-01-01T00:00:00.000Z','2026-12-03T00:00:00.000Z',at]);
  assert.equal(s.assessments.get(key('total'))?.amount,'2.000000000000000001');
  assert.equal(s.assessments.get(key('workers'))?.amount,'3.000000000000000001');
  assert.equal(s.assessments.get(key('other'))?.amount,'-1');
  assert.equal(s.assessments.get(key('total','EUR'))?.amount,'-4');
  assert.equal(s.assessments.get(key('workers','EUR')),undefined);
  assert.ok(f.valid(s.assessments.get(key('total'))!.proof));
});

test('the account can fold a disjoint partition one day and use the aggregate the next, without inferring absent products or Other',async()=>{
  using f = fixture();
  f.put(receipt(first,[line('workers','3'),line('other','1')]));
  f.put(receipt(second,[line('total','0')]));
  const s = await f.scope();
  assert.equal(s.assessments.get(key('total'))?.amount,'4');
  assert.equal(s.assessments.has(key('workers')),false);
  assert.equal(s.assessments.has(key('other')),false);
  assert.deepEqual(s.targets.find(t=>t.metricId===names.workers)?.proof.days,[[first,at]]);
  f.put(receipt(second,[line('r2','1'),line('total','0')]));
  assert.equal((await f.scope()).assessments.size,0);
});

test('an independently proven signed product works in a partial receipt and missing values cannot supply any other budget',async()=>{
  using f = fixture();
  for (const date of [first,second]) f.put(receipt(date,[[...line('workers',null).slice(0,4),true,'-2'],line('r2',null),line('other',null)]));
  const s = await f.scope();
  assert.equal(s.assessments.size,1);
  assert.equal(s.assessments.get(key('workers'))?.amount,'-4');
  f.put(receipt(second,[]));
  assert.equal((await f.scope()).assessments.size,0);
  f.put(receipt(second,[line('workers','0')]));
  assert.equal((await f.scope()).assessments.get(key('workers'))?.amount,'-2');
});

test('06:00 UTC expectation advances on any early captured day and month rollover immediately resets the period',async()=>{
  using f = fixture();
  const early = '2026-12-03T02:00:00.000Z';
  f.put(receipt(first,[line('total','1')],'2026-12-02T10:00:00.000Z'));
  const s = await f.scope(early);
  assert.equal(s.through,second+'T00:00:00.000Z');
  const proof = s.assessments.get(key('total'))!.proof;
  assert.ok(f.valid(proof));
  assert.equal((await f.scope()).assessments.size,0);
  f.put(receipt(second,[],early));
  assert.equal((await f.scope(early)).through,'2026-12-03T00:00:00.000Z');
  assert.equal((await f.scope(early)).assessments.size,0);
  assert.equal(f.valid(proof),false);
  const next = await f.scope('2027-01-01T01:00:00.000Z');
  assert.equal(next.through,'2027-01-01T00:00:00.000Z');
  assert.equal(next.targets.length,0);
});

test('later same-payer peers withdraw just the changed currency and one proof also detects a concurrent payer switch',async()=>{
  using f = fixture();
  const a = line('total','2','EUR'), b = line('workers','5'), c = line('other','-1');
  const time = '2026-12-03T02:00:00.000Z';
  for (const date of [first,second]) f.put(receipt(date,[a,b,c],time));
  f.put(receipt(second,[c,a,b],time),'peer');
  const s = await f.scope();
  const eur = s.assessments.get(key('total','EUR'))!.proof;
  const usd = s.assessments.get(key('total'))!.proof;
  assert.ok(f.valid(eur,'EUR') && f.valid(usd));
  f.put(receipt(second,[a,b,c,'malformed charge with no identifiable currency'],at),'peer');
  assert.equal(f.valid(usd),false);
  assert.equal((await f.scope()).assessments.size,0);
  f.put(receipt(second,[a],at),'peer');
  assert.equal(f.valid(usd),false);
  assert.equal(f.valid(eur,'EUR'),true);
  assert.equal((await f.scope()).assessments.has(key('total')),false);
  f.put(receipt(first,[a,b,c],at,'new-payer'));
  assert.equal((await f.scope()).assessments.size,0);
  assert.equal(f.valid(s.targets.find(t=>t.currency==='EUR')!.proof,'EUR'),false);
});

test('pending receipt overlays obey immutable ties and compare the winning payload against stored and pending peers',async()=>{
  using f = fixture();
  const early = '2026-12-03T03:00:00.000Z';
  f.put(receipt(first,[line('total','2')],early));
  f.put(receipt(second,[line('total','1')],early));
  const own = (amount:string,time:string) => ({connectionId:'own',receipt:receipt(second,[line('total',amount)],time)});
  assert.equal((await f.scope(at,own('9',early))).assessments.get(key('total'))?.amount,'3');
  assert.equal((await f.scope(at,own('9',at))).assessments.get(key('total'))?.amount,'11');
  f.put(receipt(second,[line('total','1')],at),'peer');
  assert.equal((await f.scope(at,own('9',at))).assessments.size,0);
  const update = {connectionId:'peer',receipt:receipt(second,[line('total','8')],at)};
  // At a tie, the peer's recorded amount also wins.
  assert.equal((await f.scope(at,update)).assessments.get(key('total'))?.amount,'3');
  f.put(receipt(second,[line('total','1')],early),'peer');
  assert.equal((await f.scope(at,update)).assessments.size,0);
  assert.equal(f.reads(),5);
});

test('invalid, unclosed, future, excessive and non-calendar receipts stay unavailable, including in the pending overlay',async()=>{
  using f = fixture();
  f.put(receipt(first,[line('total','2')]));
  for (const invalid of [
    receipt(second,[line('total','2','USD','2026-11-01T00:00:00.000Z')]),receipt(second,[line('total','2','USD','bogus')]),
    receipt(second,[line('total','1e9')]),receipt(second,[line('total','5'),line('total','0')]),receipt(second,[]),
    receipt(second,[line('total','2')],'2026-12-02T23:59:59.999Z'),receipt(second,[line('total','2')],'2026-12-04T06:00:00.000Z'),
    receipt(second,[line('total','2')],'invalid'),receipt(second,[line('total','2')],at,null),receipt(second,['bad shape']),
    {...receipt(second,[]),charges:null},{...receipt(second,[]),charges:'['},{...receipt(second,[]),charges:'true'},
    receipt(second,[line('total','1'.repeat(17000))])
  ]) {
    f.put(invalid);
    assert.equal((await f.scope()).assessments.size,0);
  }
  f.sql.exec("DELETE FROM cloudflare_daily_billing_receipts WHERE charge_date='2026-12-02'");
  assert.equal((await f.scope(at,{connectionId:'own',receipt:{...receipt(second,[]),charges:'['}})).assessments.size,0);
});

test('receipt byte cap withholds oversized settings batches without returning partial sums',async()=>{
  using f = fixture();
  const charges = JSON.stringify([line('total','2')]).padEnd(16_000);
  for (let i=0;i<135;i++) {
    const id = 'c'+i;
    f.sql.prepare("INSERT INTO connections VALUES (?,'cloudflare',?)").run(id,id);
    f.put({...receipt(first,[],at,id),charges},id);
  }
  assert.ok([...(await f.load()).values()].every(s=>!s.targets.length));
  assert.equal(f.reads(),1);
  assert.equal((await f.load(at,['c0'])).get('c0')?.targets.length,1);
});

test('a targeted read caps external peer bytes before loading charges and retains timestamps and affordable payer days',async()=>{
  using f = fixture();
  const early = '2026-12-03T02:00:00.000Z';
  f.put(receipt(first,[line('total','5')],'2026-12-02T06:00:00.000Z'));
  f.put(receipt(second,[line('total','2')],early));
  const charges = JSON.stringify([line('total','2')]).padEnd(16_000);
  for (let i=0;i<135;i++) {
    const id = 'external-'+i;
    f.sql.prepare("INSERT INTO connections VALUES (?,'cloudflare',?)").run(id,id);
    f.put({...receipt(second,[],early),charges},id);
  }
  const s = await f.scope(early);
  assert.deepEqual([s.through,s.latestReceiptAt],['2026-12-03T00:00:00.000Z',early]);
  assert.equal(s.assessments.size,0);
  assert.deepEqual(s.targets[0]?.proof.days,[[first,'2026-12-02T06:00:00.000Z']]);
  assert.equal(f.reads(),1);
  f.sql.exec("DELETE FROM cloudflare_daily_billing_receipts WHERE connection_id GLOB 'external-13?'");
  assert.equal((await f.scope(early)).assessments.get(key('total'))?.amount,'7');
});

test('full settings inventory shares payer partitions across 200 connections and 29 closed dates',async t=>{
  using f = fixture();
  const now = '2026-12-30T06:00:00.000Z';
  const ids = ['own','peer'];
  const all = [line('workers','3'),line('other','-1')];
  let populated = 0;
  for (const count of [30,100,200]) {
    for (let i=populated;i<count;i++) {
      if (i >= ids.length) {
        ids.push('cloud-'+i);
        f.sql.prepare("INSERT INTO connections VALUES (?,'cloudflare',?)").run(ids[i]!,ids[i]!);
      }
      for (let day=1;day<=29;day++) {
        const date = '2026-12-'+String(day).padStart(2,'0');
        f.put(receipt(date,i%2 ? all : all.toReversed(),now),ids[i]);
      }
    }
    populated = count;
    const before = performance.now();
    const scopes = await f.load(now);
    t.diagnostic(count+' connections × 29 days, '+(performance.now()-before).toFixed(1)+' ms');
    assert.equal(scopes.size,count);
    for (const s of scopes.values()) assert.equal(s.assessments.get(key('total'))?.amount,'58');
  }
  assert.equal(f.reads(),3);
});

test('bulk peer agreement matches the per-proof predicate for ties, newer changes, and missing or unidentified currencies',async()=>{
  using f = fixture();
  const now = '2026-12-02T12:00:00.000Z', stamp = '2026-12-02T06:00:00.000Z';
  const usd = line('workers','1'), eur = line('total','2','EUR'), other = line('other','-1');
  const unknown = line('workers','1','unknown'), untracked = line('total','1','ZZZ');
  f.sql.exec("INSERT INTO connections VALUES ('third','cloudflare','C')");
  for (const own of [[usd,eur,other],[unknown,usd,eur,other],[usd,eur,other,untracked]]) {
    f.put(receipt(first,own,stamp));
    for (const peer of [own,[eur,usd,other],[usd],[eur,usd,usd,other],[unknown,usd,eur,other],[],['broken'],null]) {
      for (const when of ['2026-12-02T05:00:00.000Z',stamp,'2026-12-02T09:00:00.000Z']) {
        f.put(receipt(first,peer,when),'peer');
        // A latest agreeing payer receipt cannot erase another newer contradiction.
        f.put(receipt(first,own,now),'third');
        const s = await f.scope(now);
        for (const currency of ['USD','EUR']) {
          const proof:CloudflareBudgetProof = {account:'payer',days:[[first,stamp]],closedBefore:'2026-12-02'};
          assert.equal(s.assessments.has(key('total',currency)),f.valid(proof,currency));
        }
      }
    }
  }
});
