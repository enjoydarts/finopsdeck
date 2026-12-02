import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken} from '../../../packages/core/src/security.ts';
import {confirmFocusInvoiceImport,createFocusInvoicePreview,listFocusInvoiceImports,loadFocusInvoiceImport,
  loadFocusInvoiceSource,undoFocusInvoiceImport} from '../src/lib/server/focus-invoice-imports.ts';

const now = '2026-12-02T12:00:00.000Z';
const delivered = (hour:number) => `2026-12-02T${String(hour).padStart(2,'0')}:00:00.000Z`;
const origin = 'https://admin.example';
const sample = {
  BilledCost:'10.25',BillingAccountId:'ACC',BillingCurrency:'USD',BillingPeriodEnd:'2026-12-01T00:00:00Z',
  BillingPeriodStart:'2026-11-01T00:00:00Z',ChargeCategory:'Usage',InvoiceDetailCreated:'2026-12-01T01:00:00Z',
  InvoiceDetailDescription:'Hosting',InvoiceDetailGrain:'{}',InvoiceDetailId:'detail-1',InvoiceDetailLastUpdated:'2026-12-01T01:00:00Z',
  InvoiceId:'INV-1',InvoiceIssueDate:'2026-12-01T00:00:00Z',InvoiceIssuerName:'Sample issuer',InvoiceIssueStatus:'Issued',
  PaymentDueDate:'2026-12-31T00:00:00Z',PaymentTerms:'Net 30',ReferenceInvoiceId:'INV-1'
};
function source(rows:Partial<typeof sample>[],separator = '\r\n',reverse = false) {
  const keys = Object.keys(sample) as (keyof typeof sample)[];
  if (reverse) keys.reverse();
  const cells = (values:string[]) => values.map(value => '"' + value.replaceAll('"','""') + '"').join(',');
  return [cells(keys),...rows.map(row => cells(keys.map(key => row[key] ?? sample[key])))].join(separator) + separator;
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0063_focus_invoice_detail.sql',import.meta.url),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[]) => prepare(query,values),
      all:async () => ({results:statement.all(...args)}),
      first:async () => statement.get(...args) ?? null,
      run:async () => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const key = createToken();
  return {sql,db,key,
    tryPreview:(csv:string,hour:number) => createFocusInvoicePreview(db,key,origin,csv,delivered(hour),now),
    async preview(csv:string,hour:number) {
      const result = await createFocusInvoicePreview(db,key,origin,csv,delivered(hour),now);
      if (result.state !== 'ready') assert.fail(JSON.stringify(result));
      return result.preview;
    },
    confirm:(token:string,when=now) => confirmFocusInvoiceImport(db,key,origin,token,when),
    [Symbol.dispose]:() => sql.close()
  };
}

test('replacement saves exact source, retains revisions and restores the prior version only when the latest is undone',async () => {
  using f = fixture();
  const original = '\uFEFF' + source([{BilledCost:'10.25000'}, {InvoiceDetailId:'detail-2',BilledCost:'-0.2501',ChargeCategory:'Credit'}]);
  const initial = await f.preview(original,8);
  assert.equal(initial.previous,null);
  assert.deepEqual(initial.totals,[{currency:'USD',amount:'9.9999'}]);
  assert.deepEqual((await listFocusInvoiceImports(f.db)).items,[]);
  const first = await f.confirm(initial.token);
  if (first.state !== 'saved') assert.fail(JSON.stringify(first));
  assert.deepEqual(await f.confirm(initial.token),first);
  assert.equal((await loadFocusInvoiceSource(f.db,first.id))?.source,original);
  assert.deepEqual(await f.tryPreview(source([{InvoiceDetailId:'detail-2',BilledCost:'-0.2501',ChargeCategory:'Credit'},
    {BilledCost:'10.25000'}],'\n',true),8),{state:'unchanged'});

  const replacement = await f.preview(source([{BilledCost:'20.5000'}]),9);
  assert.equal(replacement.previous?.id,first.id);
  const second = await f.confirm(replacement.token);
  if (second.state !== 'saved') assert.fail(JSON.stringify(second));
  assert.equal((await loadFocusInvoiceImport(f.db,first.id))?.batch.active,false);
  assert.deepEqual((await loadFocusInvoiceImport(f.db,second.id))?.totals,[{currency:'USD',amount:'20.5'}]);
  assert.equal(await undoFocusInvoiceImport(f.db,second.id,now),true);
  assert.equal(await undoFocusInvoiceImport(f.db,second.id,now),true);
  assert.equal((await loadFocusInvoiceImport(f.db,first.id))?.batch.active,true);
  assert.equal(await loadFocusInvoiceSource(f.db,second.id),null);
  assert.deepEqual(await f.confirm(replacement.token),{state:'undone'});
});

test('a later complete delivery may restore an earlier version of the same detail',async () => {
  using f = fixture();
  const original = source([{}]);
  assert.equal((await f.confirm((await f.preview(original,8)).token)).state,'saved');
  assert.equal((await f.confirm((await f.preview(source([{BilledCost:'20'}]),9)).token)).state,'saved');
  const latest = await f.confirm((await f.preview(original,10)).token);
  if (latest.state !== 'saved') assert.fail(JSON.stringify(latest));
  assert.equal((await listFocusInvoiceImports(f.db)).items.find(batch=>batch.active)?.id,latest.id);
  assert.deepEqual((await loadFocusInvoiceImport(f.db,latest.id))?.totals,[{currency:'USD',amount:'10.25'}]);
});

test('a new identical delivery advances the scope and prevents an older file taking effect',async () => {
  using f = fixture();
  const original = source([{}]);
  const changed = source([{BilledCost:'20'}]);
  assert.equal((await f.confirm((await f.preview(original,8)).token)).state,'saved');
  const delayed = await f.preview(changed,9);
  const later = await f.preview(original,10);
  const latest = await f.confirm(later.token);
  if (latest.state !== 'saved') assert.fail(JSON.stringify(latest));
  assert.deepEqual(await f.tryPreview(original,10),{state:'unchanged'});
  assert.deepEqual(await f.confirm(delayed.token),{state:'conflict'});
  assert.deepEqual(await f.tryPreview(changed,9),{state:'older'});
  assert.equal((await listFocusInvoiceImports(f.db)).items.find(batch=>batch.active)?.deliveredAt,delivered(10));
});

test('a scope changes atomically and stale previews cannot apply after replacement and undo',async () => {
  using f = fixture();
  const first = await f.confirm((await f.preview(source([{}]),7)).token);
  if (first.state !== 'saved') assert.fail(JSON.stringify(first));
  const a = await f.preview(source([{BilledCost:'20'}]),8);
  const b = await f.preview(source([{BilledCost:'30'}]),9);
  const result = await f.confirm(a.token);
  if (result.state !== 'saved') assert.fail(JSON.stringify(result));
  assert.deepEqual(await f.tryPreview(source([{BilledCost:'29'}]),6),{state:'older'});
  assert.equal(await undoFocusInvoiceImport(f.db,result.id,now),true);
  assert.deepEqual(await f.confirm(b.token),{state:'conflict'});
  const independent = await f.confirm((await f.preview(source([{BillingAccountId:'OTHER',BilledCost:'17'}]),6)).token);
  if (independent.state !== 'saved') assert.fail(JSON.stringify(independent));
  assert.deepEqual((await listFocusInvoiceImports(f.db)).items.filter(batch=>batch.active).map(batch=>batch.accountId).sort(),['ACC','OTHER']);
  assert.equal(await undoFocusInvoiceImport(f.db,crypto.randomUUID(),now),false);
});

test('invalid, altered and expired uploads leave no persisted version',async () => {
  using f = fixture();
  assert.equal((await f.tryPreview('BillingAccountId,BilledCost\nA,1',7)).state,'invalid');
  assert.deepEqual(await f.tryPreview(source([{}]),15),{state:'delivery'});
  const preview = await f.preview(source([{}]),7);
  assert.deepEqual(await f.confirm(preview.token.slice(0,-8)+'abcdefgh'),{state:'expired'});
  assert.deepEqual(await f.confirm(preview.token,'2026-12-02T12:15:00.000Z'),{state:'expired'});
  assert.deepEqual((await listFocusInvoiceImports(f.db)).items,[]);
});
