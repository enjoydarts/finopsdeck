import { decryptCredentials,digestToken,encryptCredentials } from '../../../../../packages/core/src/security.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { invoiceIdentity,type InvoiceFileFormat,type InvoiceFileIssue,type InvoiceImportRow,type InvoiceInput } from './invoice-file-format.ts';

const previewTtlMs = 15 * 60_000;
const pageSize = 20;
export const invoicePreviewFormLimit = 256 * 1024;
const previewContext = (origin:string) => 'invoice-import:v1:' + origin;

interface InvoiceImportBatch {
  id: string;
  format: InvoiceFileFormat;
  rowCount: number;
  createdAt: string;
  undoneAt: string | null;
}
type InvoiceRow = Pick<InvoiceImportRow,'row' | 'invoice'>;
const batchColumns = 'b.id,b.format,b.row_count AS rowCount,b.created_at AS createdAt,b.undone_at AS undoneAt';

function totalsByCurrency(rows: readonly InvoiceRow[]) {
  const totals = new Map<string,string>();
  for (const {invoice:{currency,billedAmount}} of rows) totals.set(currency,addDecimal(totals.get(currency) ?? '0',billedAmount));
  return [...totals].sort(([a],[b]) => a.localeCompare(b)).map(([currency,amount]) => ({currency,amount}));
}

export async function listInvoiceImports(db: D1Database,before?:string) {
  const anchor = before && await db.prepare('SELECT id,created_at AS createdAt FROM invoice_import_batches WHERE id=?')
    .bind(before).first<{id:string;createdAt:string}>();
  const {results} = await db.prepare(`SELECT ${batchColumns} FROM invoice_import_batches b
    ${anchor ? 'WHERE (b.created_at,b.id) < (?,?)' : ''} ORDER BY b.created_at DESC,b.id DESC LIMIT ?
  `).bind(...(anchor ? [anchor.createdAt,anchor.id] : []),pageSize + 1).all<InvoiceImportBatch>();
  const items = results.slice(0,pageSize);
  return {items,next:results.length > pageSize ? items.at(-1)!.id : null,before:anchor ? anchor.id : null};
}

export async function loadInvoiceImport(db: D1Database,id:string) {
  const {results} = await db.prepare(`SELECT ${batchColumns},i.row_number AS row,
    i.issuer,i.billing_account_id AS billingAccountId,i.invoice_id AS invoiceId,i.currency,
    i.billing_period_start AS billingPeriodStart,i.billing_period_end AS billingPeriodEnd,i.issued_on AS issuedOn,i.billed_amount AS billedAmount
    FROM invoice_import_batches b LEFT JOIN invoice_import_items i ON i.batch_id=b.id WHERE b.id=? ORDER BY i.row_number
  `).bind(id).all<InvoiceImportBatch & ({row:number} & InvoiceInput | {row:null})>();
  const first = results[0];
  if (!first) return null;
  const {format,rowCount,createdAt,undoneAt} = first;
  const rows = results.flatMap((record):InvoiceRow[] => {
    if (record.row === null) return [];
    const {row,issuer,billingAccountId,invoiceId,currency,billingPeriodStart,billingPeriodEnd,issuedOn,billedAmount} = record;
    return [{row,invoice:{issuer,billingAccountId,invoiceId,currency,billingPeriodStart,billingPeriodEnd,issuedOn,billedAmount}}];
  });
  return {batch:{id,format,rowCount,createdAt,undoneAt},rows,totals:totalsByCurrency(rows)};
}

async function existingInvoiceRows(db: D1Database,rows: readonly InvoiceImportRow[]):Promise<InvoiceFileIssue[]> {
  const candidates = JSON.stringify(rows.map(({row,identity})=>[row,identity]));
  const {results} = await db.prepare(`SELECT value ->> '$[0]' AS row,'existing' AS code
    FROM json_each(?) draft JOIN invoice_import_items i ON i.identity_key=draft.value ->> '$[1]' ORDER BY row
  `).bind(candidates).all<InvoiceFileIssue>();
  return results.map(({row,code}) => ({row,code}));
}

export async function createInvoiceImportPreview(db:D1Database,key:string,origin:string,format:InvoiceFileFormat,
  rows:readonly InvoiceImportRow[],now:string) {
  const issues = await existingInvoiceRows(db,rows);
  if (issues.length) return {state:'conflict' as const,issues};
  const inputs = rows.map(({row,invoice}) => ({row,invoice}));
  const expiresAt = new Date(Date.parse(now) + previewTtlMs).toISOString();
  const token = await encryptCredentials(key,previewContext(origin),{
    id:crypto.randomUUID(),format,expiresAt,payload:JSON.stringify(inputs)
  });
  if (token.length + 64 > invoicePreviewFormLimit) return {state:'limit' as const};
  return {state:'ready' as const,preview:{token,rows:inputs,totals:totalsByCurrency(inputs)}};
}

type ConfirmResult = {state:'saved';id:string} | {state:'expired' | 'undone'} | {state:'conflict';issues:InvoiceFileIssue[]};
export async function confirmInvoiceImport(db:D1Database,key:string,origin:string,token:string,now:string):Promise<ConfirmResult> {
  if (token.length > invoicePreviewFormLimit || !/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(token)) return {state:'expired'};
  let draft: Record<string,string>;
  try {
    draft = await decryptCredentials(key,previewContext(origin),token);
  } catch {
    return {state:'expired'};
  }
  const {id,format,expiresAt,payload} = draft;
  if (!id || !payload || !expiresAt || expiresAt <= now || (format !== 'csv' && format !== 'json')) return {state:'expired'};
  const inputs: InvoiceRow[] = JSON.parse(payload);
  const fingerprint = await digestToken(format + '\n' + payload);
  const rows = inputs.map(({row,invoice}) => ({row,identity:invoiceIdentity(invoice),invoice}));
  const nonce = crypto.randomUUID();
  let writeFailure:unknown;
  try {
    const [claim] = await db.batch([
      db.prepare(`INSERT INTO invoice_import_batches (id,format,row_count,fingerprint,commit_nonce,created_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).bind(id,format,rows.length,fingerprint,nonce,now),
      db.prepare(`INSERT INTO invoice_import_items (batch_id,row_number,identity_key,issuer,billing_account_id,invoice_id,currency,
        billing_period_start,billing_period_end,issued_on,billed_amount)
        SELECT b.id,j.value ->> '$.row',j.value ->> '$.identity',j.value ->> '$.invoice.issuer',j.value ->> '$.invoice.billingAccountId',
          j.value ->> '$.invoice.invoiceId',j.value ->> '$.invoice.currency',j.value ->> '$.invoice.billingPeriodStart',
          j.value ->> '$.invoice.billingPeriodEnd',j.value ->> '$.invoice.issuedOn',j.value ->> '$.invoice.billedAmount'
        FROM invoice_import_batches b CROSS JOIN json_each(?) j WHERE b.id=? AND b.commit_nonce=? AND b.undone_at IS NULL
      `).bind(JSON.stringify(rows),id,nonce)
    ]);
    if (claim?.meta.changes) return {state:'saved',id};
  } catch (cause) {
    writeFailure = cause;
  }
  // A response can be lost after D1 has committed. Recover the same receipt before reporting an overlap.
  const existing = await db.prepare('SELECT undone_at AS undoneAt,fingerprint FROM invoice_import_batches WHERE id=?')
    .bind(id).first<{undoneAt:string|null;fingerprint:string}>();
  if (existing?.fingerprint === fingerprint) return existing.undoneAt ? {state:'undone'} : {state:'saved',id};
  const issues = await existingInvoiceRows(db,rows);
  if (!existing && !issues.length && writeFailure !== undefined) throw writeFailure;
  return {state:'conflict',issues};
}

export async function undoInvoiceImport(db:D1Database,id:string,now:string) {
  const [saved] = await db.batch([
    db.prepare('UPDATE invoice_import_batches SET undone_at=COALESCE(undone_at,?) WHERE id=? AND created_at<=?').bind(now,id,now),
    db.prepare(`DELETE FROM invoice_import_items WHERE batch_id=? AND EXISTS (
      SELECT 1 FROM invoice_import_batches WHERE id=? AND undone_at IS NOT NULL
    )`).bind(id,id)
  ]);
  return Boolean(saved?.meta.changes);
}
