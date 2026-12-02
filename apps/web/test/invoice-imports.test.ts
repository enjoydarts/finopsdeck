import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync,type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken } from '../../../packages/core/src/security.ts';
import { confirmInvoiceImport,createInvoiceImportPreview,listInvoiceImports,loadInvoiceImport,undoInvoiceImport } from '../src/lib/server/invoice-imports.ts';
import {invoiceIdentity,type InvoiceImportRow} from '../src/lib/server/invoice-file-format.ts';

const now = '2026-12-02T10:11:12.000Z';
const origin = 'https://admin.example';
const row = (invoiceId:string,rowNumber:number,billedAmount = '25.1001',currency = 'USD'):InvoiceImportRow => {
  const invoice = {issuer:'Example Issuer',billingAccountId:'acct',invoiceId,currency,billedAmount,
    billingPeriodStart:'2026-11-01',billingPeriodEnd:'2026-12-01',issuedOn:'2026-12-01'};
  return {row:rowNumber,invoice,identity:invoiceIdentity(invoice)};
};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0062_invoice_imports.sql',import.meta.url),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[]) => prepare(query,values),
      all:async () => ({results:statement.all(...args)}),
      first:async () => statement.get(...args) ?? null,
      run:() => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare,batch:async (statements:ReturnType<typeof prepare>[]) => {
    sql.exec('BEGIN');
    try {
      const result = statements.map(s => s.run());
      sql.exec('COMMIT');
      return result;
    } catch (cause) {
      sql.exec('ROLLBACK');
      throw cause;
    }
  }} as unknown as D1Database;
  const key = createToken();
  return {db,sql,key,async preview(rows:InvoiceImportRow[],format:'csv'|'json' = 'csv') {
    const result = await createInvoiceImportPreview(db,key,origin,format,rows,now);
    assert.equal(result.state,'ready');
    if (result.state !== 'ready') assert.fail('preview unavailable');
    return result.preview.token;
  }, confirm(token:string,when=now) {return confirmInvoiceImport(db,key,origin,token,when);},
  [Symbol.dispose]:() => sql.close()};
}

test('preview is read-only, confirmation is exactly once, and undo preserves the batch audit',async () => {
  using f = fixture();
  const rows = [row('invoice-1',2),row('credit-1',3,'-0.1001'),row('invoice-2',4,'0','JPY')];
  const token = await f.preview(rows);
  assert.ok(!token.includes('invoice-1'));
  assert.deepEqual((await listInvoiceImports(f.db)).items,[]);
  const result = await f.confirm(token);
  assert.equal(result.state,'saved');
  if (result.state !== 'saved') return;
  assert.deepEqual(await f.confirm(token),result);
  const saved = await loadInvoiceImport(f.db,result.id);
  assert.deepEqual(saved?.rows,rows.map(({row,invoice})=>({row,invoice})));
  assert.deepEqual(saved?.totals,[{currency:'JPY',amount:'0'},{currency:'USD',amount:'25'}]);
  assert.equal(await undoInvoiceImport(f.db,result.id,now),true);
  assert.equal(await undoInvoiceImport(f.db,result.id,now),true);
  assert.equal(await undoInvoiceImport(f.db,crypto.randomUUID(),now),false);
  assert.deepEqual(await f.confirm(token),{state:'undone'});
  const archive = await loadInvoiceImport(f.db,result.id);
  assert.equal(archive?.batch.undoneAt,now);
  assert.equal(archive?.batch.rowCount,3);
  assert.deepEqual(archive?.rows,[]);
  assert.equal((await f.confirm(await f.preview(rows,'json'))).state,'saved');
});

test('concurrent overlapping imports preserve the original amount and roll back all conflicting rows',async () => {
  using f = fixture();
  const first = await f.preview([row('overlap',2),row('first-only',3)]);
  const second = await f.preview([row('second-only',2),row('overlap',3,'500','EUR')]);
  const submitted = await Promise.all([f.confirm(first),f.confirm(second)]);
  assert.deepEqual(submitted.map(result=>result.state).sort(),['conflict','saved']);
  assert.equal((await listInvoiceImports(f.db)).items.length,1);
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM invoice_import_items').get()?.count,2);
  const next = await createInvoiceImportPreview(f.db,f.key,origin,'json',[row('overlap',4)],now);
  assert.deepEqual(next,{state:'conflict',issues:[{row:4,code:'existing'}]});
});

test('encrypted previews reject altered, wrong-origin and expired forms before writing',async () => {
  using f = fixture();
  const token = await f.preview([row('invoice-1',2)]);
  assert.deepEqual(await f.confirm(token.slice(0,-8) + 'abcdabcd'),{state:'expired'});
  assert.deepEqual(await confirmInvoiceImport(f.db,f.key,'https://other.example',token,now),{state:'expired'});
  assert.deepEqual(await f.confirm(token,'2026-12-02T11:12:00.000Z'),{state:'expired'});
  assert.deepEqual((await listInvoiceImports(f.db)).items,[]);
});

test('a lost D1 response after commit returns the original batch on recovery',async () => {
  using f = fixture();
  const token = await f.preview([row('once',2)]);
  const lostResponse = {...f.db,batch:async (statements:D1PreparedStatement[]) => {
    await f.db.batch(statements);
    throw new Error('synthetic post-commit timeout');
  }} as D1Database;
  const result = await confirmInvoiceImport(lostResponse,f.key,origin,token,now);
  assert.equal(result.state,'saved');
  assert.deepEqual(await f.confirm(token),result);
  assert.equal((await listInvoiceImports(f.db)).items.length,1);
});
