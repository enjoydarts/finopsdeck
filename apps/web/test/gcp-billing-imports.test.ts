import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken} from '../../../packages/core/src/security.ts';
import {
  confirmGcpBillingImport,createGcpBillingPreview,gcpBillingPreviewFormLimit,listGcpBillingImports,
  loadGcpBillingImport,loadGcpBillingSource,undoGcpBillingImport
} from '../src/lib/server/gcp-billing-imports.ts';

const now = '2026-12-02T12:00:00.000Z';
const origin = 'https://admin.example';
const account = '012345-ABCDEF-012345';
const tick = (n:number) => '2026-12-02T08:00:00.' + String(n).padStart(6,'0') + 'Z';

function snapshot(n:number,groups:string[][] = [['Compute']],invoiceMonth = '202611') {
  const parts = groups.map((services,i) => ({
    name:'part' + i + '.jsonl',
    text:'\uFEFF' + services.map(description => JSON.stringify({
      billing_account_id:account,invoice:{month:invoiceMonth},service:{id:'6F81-5844-456A',description},
      sku:{id:'ABCD-1234-5678',description:'Meter'},project:{id:'project-1'},
      usage_start_time:'2026-10-31T12:00:00Z',usage_end_time:'2026-10-31T13:00:00Z',export_time:'2026-12-01T00:00:00Z',
      cost_type:'regular',currency:'USD',cost:'0.100000001',credits:[{amount:'-0.01',type:'PROMOTION'}]
    })).join('\r\n') + '\r\n'
  }));
  return {parts,accountId:account,invoiceMonth,capturedAt:tick(n),expectedRows:groups.flat().length};
}

function fixture(observeRead?:(result:unknown)=>void) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0068_gcp_billing_imports.sql',import.meta.url),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[]) => prepare(query,values),
      all:async () => {
        const results = statement.all(...args);
        observeRead?.(results);
        return {results};
      },
      first:async () => {
        const result = statement.get(...args) ?? null;
        observeRead?.(result);
        return result;
      },
      run:async () => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const key = createToken();
  const tryPreview = (source:ReturnType<typeof snapshot>) => createGcpBillingPreview(db,key,origin,source,now);
  const confirm = (token:string,when=now) => confirmGcpBillingImport(db,key,origin,token,when);
  async function preview(source:ReturnType<typeof snapshot>) {
    const result = await tryPreview(source);
    if (result.state !== 'ready') assert.fail(JSON.stringify(result));
    return result.preview;
  }
  async function save(source:ReturnType<typeof snapshot>) {
    const draft = await preview(source);
    const result = await confirm(draft.token);
    if (result.state !== 'saved') assert.fail(JSON.stringify(result));
    return result.id;
  }
  return {db,key,tryPreview,confirm,preview,save,[Symbol.dispose]:() => sql.close()};
}

test('concurrent retries save one snapshot with exact files, paged detail, and decimal totals',async () => {
  using f = fixture();
  const input = snapshot(1,[Array(50).fill('Compute'),['Cloud Storage']]);
  const original = structuredClone(input);
  const pending = f.preview(input);
  Object.assign(input,snapshot(2,[['Different']]));
  const draft = await pending;
  assert.equal(draft.previous,null);
  assert.equal(draft.rowCount,51);
  assert.equal(draft.rows.length,50);
  assert.deepEqual((await listGcpBillingImports(f.db)).items,[]);
  const [result,retry] = await Promise.all([f.confirm(draft.token),f.confirm(draft.token)]);
  if (result.state !== 'saved') assert.fail(JSON.stringify(result));
  assert.deepEqual(retry,result);
  const {id} = result;
  assert.deepEqual((await listGcpBillingImports(f.db)).items.map(batch=>batch.id),[id]);
  for (const {name,text} of original.parts) assert.deepEqual(await loadGcpBillingSource(f.db,id,name),{source:text});
  assert.equal(await loadGcpBillingSource(f.db,id,'../part0.jsonl'),null);
  assert.equal(await loadGcpBillingSource(f.db,'unknown','part0.jsonl'),null);
  const detail = await loadGcpBillingImport(f.db,id,5);
  assert.equal(detail?.page,2);
  assert.equal(detail?.totalPages,2);
  assert.equal(detail?.rows.length,1);
  assert.equal(detail?.batch.capturedAt,tick(1));
  assert.deepEqual(detail?.totals,[{currency:'USD',gross:'5.100000051',credits:'-0.51',net:'4.590000051'}]);
  assert.equal(detail?.batch.active,true);
});

test('new captures advance the watermark even for identical rows, and both account and month isolate versions',async () => {
  using f = fixture();
  const id = await f.save(snapshot(1,[['A','B']]));
  const equivalent = snapshot(1,[['B'],['A']]);
  assert.deepEqual(await f.tryPreview(equivalent),{state:'unchanged'});
  assert.deepEqual(await f.tryPreview(snapshot(1,[['Changed']])),{state:'older'});
  const delayed = await f.preview(snapshot(3,[['Delayed']]));
  const latest = await f.save(snapshot(4,[['A','B']]));
  assert.deepEqual(await f.confirm(delayed.token),{state:'conflict'});
  assert.deepEqual(await f.tryPreview(snapshot(2)),{state:'older'});
  const month = await f.save(snapshot(1,[['Independent']],'202610'));
  const other = snapshot(1);
  other.accountId = '123456-ABCDEF-123456';
  for (const part of other.parts) part.text = part.text.replace(account,other.accountId);
  const anotherAccount = await f.save(other);
  assert.deepEqual((await listGcpBillingImports(f.db)).items.filter(batch=>batch.active).map(batch=>batch.id).sort(),
    [latest,month,anotherAccount].sort());
  assert.equal((await loadGcpBillingImport(f.db,id))?.batch.active,false);
});

test('competing drafts serialize and undo erases source, restores the previous version and invalidates stale confirmations',async () => {
  using f = fixture();
  const prior = await f.save(snapshot(1));
  const sources = [snapshot(2,[['First candidate']]),snapshot(3,[['Second candidate']])];
  const drafts = await Promise.all(sources.map(f.preview));
  const outcomes = await Promise.all(drafts.map(draft=>f.confirm(draft.token)));
  assert.deepEqual(outcomes.map(result=>result.state).sort(),['conflict','saved']);
  const index = outcomes.findIndex(result=>result.state === 'saved');
  const winner = outcomes[index]!;
  if (winner.state !== 'saved') assert.fail();
  const stale = await f.preview(snapshot(4));
  assert.equal(stale.previous?.id,winner.id);
  assert.equal(await undoGcpBillingImport(f.db,winner.id,now),true);
  assert.deepEqual(await f.confirm(drafts[index]!.token),{state:'undone'});
  assert.deepEqual(await f.confirm(stale.token),{state:'conflict'});
  assert.equal(await loadGcpBillingSource(f.db,winner.id,'part0.jsonl'),null);
  assert.deepEqual((await loadGcpBillingImport(f.db,winner.id))?.rows,[]);
  assert.equal((await loadGcpBillingImport(f.db,prior))?.batch.active,true);
  assert.deepEqual(await f.tryPreview({...snapshot(4,[['Different']]),capturedAt:sources[index]!.capturedAt}),{state:'older'});
  assert.notEqual(await f.save(sources[index]!),winner.id);
});

test('draft origin, expiry, capture time, and form bounds are enforced',async () => {
  using f = fixture();
  const source = snapshot(1);
  const {token} = await f.preview(source);
  assert.deepEqual(await confirmGcpBillingImport(f.db,f.key,'https://other.example',token,now),{state:'expired'});
  assert.deepEqual(await f.confirm(token,'2026-12-02T12:15:00.000Z'),{state:'expired'});
  assert.deepEqual(await f.confirm(token,'2026-12-02T08:00:00.000Z'),{state:'expired'});
  assert.deepEqual(await f.confirm('a'.repeat(gcpBillingPreviewFormLimit+1)),{state:'expired'});
  const future = await f.tryPreview({...source,capturedAt:'2026-12-02T12:00:00.000001Z'});
  assert.equal(future.state,'invalid');
  assert.deepEqual((await listGcpBillingImports(f.db)).items,[]);
});

test('a full page has no fractional or empty next page',async () => {
  using f = fixture();
  const id = await f.save(snapshot(1,[Array(50).fill('Compute')]));
  const detail = await loadGcpBillingImport(f.db,id,2);
  assert.deepEqual([detail?.totalPages,detail?.page,detail?.rows.length],[1,1,50]);
});

test('history cursor keeps all batches with identical creation timestamps',async () => {
  using f = fixture();
  const ids = [];
  for (let i=1;i<=21;i++) ids.push(await f.save(snapshot(i)));
  const first = await listGcpBillingImports(f.db);
  assert.equal(first.items.length,20);
  assert.ok(first.next);
  const second = await listGcpBillingImports(f.db,first.next);
  assert.equal(second.before,first.next);
  assert.equal(second.next,null);
  assert.deepEqual([...first.items,...second.items].map(batch=>batch.id),ids.toSorted().reverse());
});

test('the final detail page reads its own row from SQLite without transferring the large preceding rows',async () => {
  let readBytes = 0;
  using f = fixture(result => { readBytes += Buffer.byteLength(JSON.stringify(result)); });
  const id = await f.save(snapshot(1,[Array(100).fill('a'.repeat(1000)),['last row']]));
  readBytes = 0;
  const last = await loadGcpBillingImport(f.db,id,3);
  assert.deepEqual(last?.rows.map(item=>[item.service,item.file,item.row]),[['last row','part1.jsonl',1]]);
  assert.equal(last?.totalPages,3);
  assert.ok(readBytes < 8192,`Single detail row read ${readBytes} bytes`);
  await undoGcpBillingImport(f.db,id,now);
  const undone = await loadGcpBillingImport(f.db,id,3);
  assert.deepEqual([undone?.page,undone?.totalPages,undone?.rows,undone?.totals,undone?.parts],[1,1,[],[],[]]);
});
