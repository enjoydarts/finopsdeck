import {z} from 'zod';
import {buildFocusInvoiceExport,focusInvoiceExportLimits} from './focus-invoice-export-format.ts';

export {focusInvoiceExportLimits};

export const focusInvoiceExportErrors = {
  selection:'focusInvoice.exportSelection',stale:'focusInvoice.exportStale',invalid:'focusInvoice.exportInvalid',
  scope:'focusInvoice.exportScope',overlap:'focusInvoice.exportOverlap',columns:'focusInvoice.exportColumns',
  invoiceConflict:'focusInvoice.exportInvoiceConflict',unsafe:'focusInvoice.exportUnsafe',limit:'focusInvoice.exportLimit'
} as const;

type ExportError = keyof typeof focusInvoiceExportErrors;
const uuid = z.uuid();

export function readFocusInvoiceExportSelection(input:readonly unknown[]) {
  if (input.length < 1 || input.length > focusInvoiceExportLimits.batches) return null;
  const ids = new Set<string>();
  for (const value of input) {
    const id = uuid.safeParse(value);
    if (!id.success) return null;
    ids.add(id.data.toLowerCase());
  }
  return ids.size === input.length ? [...ids] : null;
}

export function focusInvoiceExportErrorStatus(state:ExportError) {
  if (state === 'selection') return 400;
  if (state === 'limit') return 413;
  if (state === 'invalid') return 422;
  return 409;
}

export async function loadFocusInvoiceExport(db:D1Database,input:readonly unknown[]) {
  if (input.length > focusInvoiceExportLimits.batches) return {state:'limit' as const};
  const ids = readFocusInvoiceExportSelection(input);
  if (!ids) return {state:'selection' as const};
  // Resolve exact active revisions and budget their source bytes in the same read.
  const archive = await db.prepare(`
    WITH selected AS MATERIALIZED (
      SELECT b.id,b.row_count,LENGTH(CAST(b.source_csv AS BLOB)) AS bytes
      FROM json_each(?1) requested CROSS JOIN focus_invoice_batches b ON b.id=requested.value
      WHERE b.undone_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM focus_invoice_batches newer WHERE newer.scope_key=b.scope_key
          AND newer.undone_at IS NULL AND newer.delivered_at>b.delivered_at
      )
    ), budget AS (
      SELECT COUNT(*) AS count,SUM(row_count) AS rows,SUM(bytes) AS bytes FROM selected
    )
    SELECT count,rows,CASE WHEN count=?2 AND rows<=?3 AND bytes<=?4 THEN (
      SELECT json_group_array(json_object('id',b.id,'source',b.source_csv))
      FROM selected s CROSS JOIN focus_invoice_batches b ON b.id=s.id
    ) END AS sources FROM budget
  `).bind(JSON.stringify(ids),ids.length,focusInvoiceExportLimits.rows,focusInvoiceExportLimits.bytes)
    .first<{count:number; rows:number; sources:string|null}>();
  if (!archive || archive.count !== ids.length) return {state:'stale' as const};
  if (archive.sources === null) return {state:'limit' as const};
  const result = buildFocusInvoiceExport(JSON.parse(archive.sources));
  return result.state === 'ready' && result.summary.rowCount !== archive.rows ? {state:'invalid' as const} : result;
}
