import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { neonTransferQuote } from '../src/lib/server/neon-transfer-quote.ts';
import { loadNeonTransferEstimate } from '../src/lib/server/neon-compute-estimate.ts';

const term = {state:'ready',plan:'scale',periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'} as const;
const observedAt = '2026-12-06T10:30:00.000Z';
const window = {start:'2026-11-01',end:'2026-11-04'};
const day = (date:string,publicBytes:string|null,privateBytes:string|null) => ({
  date,cuSeconds:null,storage:{},transfer:{publicBytes,privateBytes}
});
const usd = (amount:string)=>({amount,currency:'USD'});

test('public bytes cross each project allowance separately, including one-byte increments at the quoted rates',()=>{
  const projects = [
    {id:'z',daily:[day('2026-11-01','499999999999','0'),day('2026-11-02','2','1000000000'),day('2026-11-03','1000000000','0')]},
    {id:'a',daily:[day('2026-11-01','400000000000','0'),day('2026-11-02','0','0'),day('2026-11-03','0','0')]}
  ];
  const quote = neonTransferQuote({...term,projects},window,observedAt)!;
  assert.deepEqual(quote.daily.map(d=>[d.date,d.publicTransfer.billableBytes,d.publicTransfer.estimatedCost]),
    [['2026-11-01','0',usd('0')],['2026-11-02','1',usd('0.00000000009')],['2026-11-03','1000000000',usd('0.09')]]);
  assert.deepEqual(quote.projects.map(p=>[p.id,p.remainingPublicAllowanceBytes]),[['a','100000000000'],['z','0']]);
  assert.deepEqual(quote.publicTransfer,{observedBytes:'901000000001',reported:6,expected:6,state:'ready',
    billableBytes:'1000000001',estimatedCost:usd('0.09000000009')});
  assert.deepEqual(quote.total,usd('0.10000000009'));
  assert.equal(quote.rateCheckedOn,'2026-12-06');
  assert.equal(quote.observedAt,observedAt);
  assert.equal(quote.publicAllowanceBytes,'500000000000');
  assert.equal(quote.publicRate,'0.09');
  assert.equal(quote.privateRate,'0.01');
  assert.deepEqual(quote.periodEnd,term.periodEnd);
});

test('a public gap preserves earlier daily charges and complete projects while private byte counts retain integer precision',()=>{
  const projects = [
    {id:'a',daily:[day('2026-11-01','499000000000','9007199254740993'),day('2026-11-02',null,'0'),day('2026-11-03','1','0')]},
    {id:'b',daily:[day('2026-11-01','0','0'),day('2026-11-02','0','0'),day('2026-11-03','0','0')]}
  ];
  const quote = neonTransferQuote({...term,projects},window,observedAt)!;
  assert.deepEqual(quote.daily.map(d=>[d.publicTransfer.state,d.publicTransfer.reported,d.publicTransfer.estimatedCost]),[
    ['ready',2,usd('0')],['incomplete',1,null],['incomplete',2,null]
  ]);
  assert.deepEqual(quote.publicTransfer,{observedBytes:'499000000001',reported:5,expected:6,state:'incomplete',billableBytes:null,estimatedCost:null});
  assert.deepEqual(quote.projects.map(p=>[p.id,p.publicDailyBytes]),[
    ['a',['499000000000',null,'1']],['b',['0','0','0']]
  ]);
  assert.deepEqual(quote.projects.map(p=>[p.publicTransfer.state,p.remainingPublicAllowanceBytes]),[['incomplete',null],['ready','500000000000']]);
  assert.deepEqual(quote.privateTransfer,{observedBytes:'9007199254740993',reported:6,expected:6,state:'ready',
    billableBytes:'9007199254740993',estimatedCost:usd('90071.99254740993')});
  assert.equal(quote.total,null);
});

test('a public gap after exhaustion leaves zero allowance and later reported days fully billable',()=>{
  const projects = [{id:'one',daily:[day('2026-11-01','501000000000','0'),day('2026-11-02',null,'0'),day('2026-11-03','1','0')]}];
  const quote = neonTransferQuote({...term,projects},window,observedAt)!;
  assert.deepEqual(quote.daily.map(d=>[d.publicTransfer.state,d.publicTransfer.estimatedCost]),[
    ['ready',usd('0.09')],['incomplete',null],['ready',usd('0.00000000009')]
  ]);
  assert.equal(quote.projects[0]!.remainingPublicAllowanceBytes,'0');
  assert.equal(quote.projects[0]!.publicTransfer.billableBytes,null);
  assert.equal(quote.total,null);
});

test('known volumes can establish exhaustion after a gap, without pricing the uncertain crossing day',()=>{
  const projects = [{id:'one',daily:[day('2026-11-01','100000000000','0'),day('2026-11-02',null,'0'),
    day('2026-11-03','0','0'),day('2026-11-04','400000000001','0'),day('2026-11-05','1000000000','0')]}];
  const quote = neonTransferQuote({...term,projects},{...window,end:'2026-11-06'},observedAt)!;
  assert.deepEqual(quote.daily.map(d=>d.publicTransfer.estimatedCost),[usd('0'),null,usd('0'),null,usd('0.09')]);
  assert.equal(quote.projects[0]!.remainingPublicAllowanceBytes,'0');
  assert.equal(quote.publicTransfer.estimatedCost,null);
  assert.equal(quote.total,null);
});

test('a missing opening or a sub-millisecond boundary does not consume a fresh allowance',()=>{
  const projects = [{id:'one',daily:[day('2026-11-02','5','0'),day('2026-11-03','0','1')]}];
  const partial = {start:'2026-11-02',end:'2026-11-04'};
  for (const periodStart of [term.periodStart,'2026-11-01T23:59:59.999999Z','2026-11-02T00:00:00.000001Z']) {
    const quote = neonTransferQuote({...term,periodStart,projects},partial,observedAt)!;
    assert.deepEqual(quote.publicTransfer,{state:'opening_required',observedBytes:'5',reported:2,expected:2,billableBytes:null,estimatedCost:null});
    assert.deepEqual(quote.daily.map(d=>d.publicTransfer.state),['opening_required','opening_required']);
    assert.equal(quote.projects[0]!.remainingPublicAllowanceBytes,null);
    assert.equal(quote.privateTransfer.estimatedCost?.amount,'0.00000000001');
    assert.equal(quote.total,null);
  }
});

test('Scale omits a partial private cost, and Launch ignores private-only usage while retaining explicit public zero',()=>{
  const single = {start:'2026-11-01',end:'2026-11-02'};
  const projects = [{id:'p',daily:[day(single.start,'0',null)]}];
  const scale = neonTransferQuote({...term,projects},single,observedAt)!;
  assert.equal(scale.total,null);
  assert.deepEqual(scale.privateTransfer,{observedBytes:null,reported:0,expected:1,state:'incomplete',billableBytes:null,estimatedCost:null});
  const launch = neonTransferQuote({...term,plan:'launch',projects},single,observedAt)!;
  assert.deepEqual(launch.total,usd('0'));
  assert.equal(launch.privateRate,null);
  assert.deepEqual(launch.privateTransfer,{observedBytes:null,reported:0,expected:0,state:'not_applicable',billableBytes:null,estimatedCost:null});
  const onlyPrivate = [{id:'p',daily:[day(single.start,null,'0')]}];
  assert.equal(neonTransferQuote({...term,plan:'launch',projects:onlyPrivate},single,observedAt),null);
  assert.equal(neonTransferQuote({...term,projects:onlyPrivate},single,observedAt)?.privateTransfer.estimatedCost?.amount,'0');
});

test('only active Neon credentials expose transfer quotes saved for their own generation',async()=>{
  using sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0146_neon_organization_transfer']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = {prepare(query:string) {
    const stmt = sqlite.prepare(query);
    return {bind(...args:SQLInputValue[]) {return {first:()=>stmt.get(...args) ?? null};}};
  }} as unknown as D1Database;
  const load = ()=>loadNeonTransferEstimate(db,'n');
  assert.equal(await load(),null);
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES('n','neon','Neon','connected','2026-12-01',0);
    INSERT INTO credentials(connection_id,encrypted) VALUES('n','ciphertext')`);
  const projects = [{id:'p',daily:[day('2026-11-01','100','20')]}];
  const quote = neonTransferQuote({...term,projects},{start:'2026-11-01',end:'2026-11-02'},observedAt);
  sqlite.prepare("INSERT INTO neon_organization_transfer_quotes SELECT id,generation,?,? FROM connections WHERE id='n'").run(observedAt,JSON.stringify(quote));
  assert.deepEqual(await load(),{connection:{id:'n',label:'Neon'},active:true,quote});
  sqlite.exec("UPDATE connections SET generation=generation+1 WHERE id='n'");
  assert.equal((await load())?.quote,null);
  sqlite.exec("UPDATE connections SET generation=generation-1,status='paused' WHERE id='n'");
  assert.equal((await load())?.quote,null);
  sqlite.exec("UPDATE connections SET status='connected' WHERE id='n'; DELETE FROM credentials WHERE connection_id='n'");
  assert.deepEqual(await load(),{connection:{id:'n',label:'Neon'},active:false,quote:null});
});

test('fifty projects over thirty-one days retain exact normalized provider integers within the stored quote limit',()=>{
  // A 128-character JSON number token with exponent 100 can expand to 224 digits.
  const maximum = '9'.repeat(124) + '0'.repeat(100);
  const daily = Array.from({length:31},(_,i)=>day('2026-10-' + String(i+1).padStart(2,'0'),maximum,maximum));
  const projects = Array.from({length:50},(_,i)=>({id:'p'.repeat(58) + String(i).padStart(2,'0'),daily}));
  const quote = neonTransferQuote({...term,periodStart:'2026-10-01T00:00:00.000Z',projects},
    {start:'2026-10-01',end:'2026-11-01'},observedAt)!;
  assert.ok(quote.total);
  assert.ok(JSON.stringify(quote).length <= 524_288);
  for (const project of quote.projects) assert.deepEqual(project.publicDailyBytes,Array(31).fill(maximum));
});
