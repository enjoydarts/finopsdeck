import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { neonStorageQuote } from '../src/lib/server/neon-storage-quote.ts';
import { loadNeonStorageEstimate } from '../src/lib/server/neon-compute-estimate.ts';

const window = {start:'2026-12-03',end:'2026-12-05'};
const term = {state:'ready',plan:'launch',periodStart:'2026-12-01T00:00:00.000Z',periodEnd:null} as const;
const observedAt = '2026-12-06T08:00:00.000Z';
const usd = (amount:string)=>({amount,currency:'USD'});
const zero = {
  root_branch_bytes_month:'0',child_branch_bytes_month:'0',instant_restore_bytes_month:'0',
  snapshot_storage_bytes_month:'0',object_storage_bytes_month:'0'
};
const day = (date:string,storage:Partial<typeof zero>)=>({date,cuSeconds:null,storage,transfer:{publicBytes:null,privateBytes:null}});

test('Neon reprices complete storage at decimal GB-month rates and retains sub-atto-dollar amounts',()=>{
  const projects = [{id:'p',daily:[
    day('2026-12-03',{
      root_branch_bytes_month:'1000000000',child_branch_bytes_month:'2000000000',instant_restore_bytes_month:'3000000000',
      snapshot_storage_bytes_month:'4000000000',object_storage_bytes_month:'5000000000'
    }),
    day('2026-12-04',{...zero,object_storage_bytes_month:'0.0000000000000000001'})
  ]}];
  const quote = neonStorageQuote({...term,plan:'scale',projects},window,observedAt)!;
  assert.deepEqual(quote.components.map(c=>c.estimatedCost?.amount),['0.35','0.7','0.6','0.36','0.1150000000000000000000000000023']);
  assert.deepEqual(quote.total,usd('2.1250000000000000000000000000023'));
  assert.deepEqual(quote.daily[1]!.components[4]!.estimatedCost,usd('0.0000000000000000000000000000023'));
  assert.equal(quote.rateCheckedOn,'2026-12-06');
  assert.equal(quote.rateSourceUrl,'https://neon.com/docs/introduction/plans#object-storage');
  assert.equal(quote.observedAt,observedAt);
});

test('Neon partial reports retain known quantities, scope costs independently, and distinguish unreported from zero',()=>{
  const projects = [
    {id:'z',daily:[day('2026-12-03',{root_branch_bytes_month:'0'}),day('2026-12-04',{})]},
    {id:'a',daily:[day('2026-12-03',{root_branch_bytes_month:'0'}),day('2026-12-04',{root_branch_bytes_month:'10000000000'})]}
  ];
  const quote = neonStorageQuote({...term,projects},window,observedAt)!;
  assert.equal(quote.total,null);
  assert.deepEqual(quote.components[0],{meter:'root_branch_bytes_month',rate:'0.35',reported:3,expected:4,
    observedByteMonths:'10000000000',estimatedCost:null});
  assert.deepEqual(quote.components[2],{meter:'instant_restore_bytes_month',rate:'0.20',reported:0,expected:4,
    observedByteMonths:null,estimatedCost:null});
  assert.deepEqual(quote.projects.map(p=>[p.id,p.components[0]!.estimatedCost]),[['a',usd('3.5')],['z',null]]);
  assert.deepEqual(quote.daily.map(d=>[d.date,d.components[0]!.estimatedCost]),[['2026-12-03',usd('0')],['2026-12-04',null]]);
  assert.equal(neonStorageQuote({...term,projects:[{id:'p',daily:[day('2026-12-03',{}),day('2026-12-04',{})]}]},window,observedAt),null);
});

test('only an active Neon connection exposes its own generation of saved storage evidence',async()=>{
  using sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0145_neon_organization_storage']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = {prepare(query:string) {
    const stmt = sqlite.prepare(query);
    return {bind(...args:SQLInputValue[]) {return {first:()=>stmt.get(...args) ?? null};}};
  }} as unknown as D1Database;
  const quote = neonStorageQuote({...term,projects:[{id:'p',daily:[day('2026-12-03',zero),day('2026-12-04',zero)]}]},window,observedAt);
  const load = ()=>loadNeonStorageEstimate(db,'n');
  assert.equal(await load(),null);
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES('n','neon','Neon','connected','2026-12-01',0);
    INSERT INTO credentials(connection_id,encrypted) VALUES ('n','ciphertext')`);
  sqlite.prepare("INSERT INTO neon_organization_storage_quotes SELECT id,generation,?,? FROM connections WHERE id='n'").run(observedAt,JSON.stringify(quote));
  assert.deepEqual(await load(),{connection:{id:'n',label:'Neon'},active:true,quote});
  sqlite.exec("UPDATE connections SET generation=generation+1 WHERE id='n'");
  assert.deepEqual(await load(),{connection:{id:'n',label:'Neon'},active:true,quote:null});
  sqlite.exec("UPDATE connections SET generation=generation-1,status='paused' WHERE id='n'");
  assert.equal((await load())?.quote,null);
  sqlite.exec("UPDATE connections SET status='connected' WHERE id='n'; DELETE FROM credentials WHERE connection_id='n'");
  assert.deepEqual(await load(),{connection:{id:'n',label:'Neon'},active:false,quote:null});
});
