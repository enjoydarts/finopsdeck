import {parseAwsFocusExport} from './aws-focus-format.ts';
import {decodeAwsFocusUpload,type AwsFocusUpload} from './aws-focus-upload.ts';
import {compareAwsInvoiceDetail,type AwsInvoiceReconcileRow} from './aws-focus-invoice-comparison.ts';
import type {FocusInvoiceDataset} from './focus-invoice-format.ts';

interface ArchivePair {
  awsId: string;
  awsExportArn: string;
  awsExecutionId: string;
  awsBillingMonth: string;
  awsCreatedAt: string;
  awsRowCount: number;
  awsRows: string | null;
  awsManifest: string | null;
  awsParts: string | null;
  invoiceId: string;
  invoiceIssuer: string;
  invoiceAccountId: string;
  invoicePeriodStart: string;
  invoicePeriodEnd: string;
  invoiceDeliveredAt: string;
  invoiceRowCount: number;
  invoiceRows: string;
}

async function rowsFromAws(pair:ArchivePair):Promise<AwsInvoiceReconcileRow[]|null> {
  if (pair.awsRows !== null) {
    const rows = JSON.parse(pair.awsRows) as AwsInvoiceReconcileRow[];
    return Array.isArray(rows) && rows.length === pair.awsRowCount ? rows : null;
  }
  // Older report projections did not retain InvoiceIssuerName. Recover only from that execution's saved files.
  if (pair.awsManifest === null || pair.awsParts === null) return null;
  const parts = JSON.parse(pair.awsParts) as AwsFocusUpload['parts'];
  const decoded = await decodeAwsFocusUpload({manifest:pair.awsManifest,parts});
  if (decoded.state !== 'ready') return null;
  const parsed = parseAwsFocusExport(decoded.source);
  if (parsed.state !== 'ready') return null;
  const {scope,executionId,rows} = parsed.dataset;
  return scope.exportArn === pair.awsExportArn && scope.billingMonth === pair.awsBillingMonth &&
    executionId === pair.awsExecutionId && rows.length === pair.awsRowCount ? rows : null;
}

export async function loadAwsInvoiceReconciliation(db:D1Database, awsId:string, invoiceId:string) {
  // Read the exact pair in one SQLite snapshot. Only the current Invoice Detail revision may supply issued amounts.
  const pair = await db.prepare(`
    SELECT a.id AS awsId,a.export_arn AS awsExportArn,a.execution_id AS awsExecutionId,a.billing_month AS awsBillingMonth,
      a.created_at AS awsCreatedAt,a.row_count AS awsRowCount,
      CASE WHEN a.report ->> '$.invoiceEvidenceVersion'=1 THEN (
        SELECT json_group_array(json_object('billingAccountId',r.value ->> '$.billingAccountId',
          'billingStart',r.value ->> '$.billingStart','billingEnd',r.value ->> '$.billingEnd',
          'invoiceId',r.value ->> '$.invoiceId','invoiceIssuerName',r.value ->> '$.invoiceIssuerName',
          'currency',r.value ->> '$.currency','chargeCategory',r.value ->> '$.chargeCategory','billed',r.value ->> '$.billed'))
        FROM json_each(a.report,'$.rows') r
      ) END AS awsRows,
      CASE WHEN a.report ->> '$.invoiceEvidenceVersion' IS NOT 1 THEN a.source_manifest END AS awsManifest,
      CASE WHEN a.report ->> '$.invoiceEvidenceVersion' IS NOT 1 THEN a.source_parts END AS awsParts,
      i.id AS invoiceId,i.issuer AS invoiceIssuer,i.account_id AS invoiceAccountId,i.period_start AS invoicePeriodStart,
      i.period_end AS invoicePeriodEnd,i.delivered_at AS invoiceDeliveredAt,i.row_count AS invoiceRowCount,i.report -> '$.rows' AS invoiceRows
    FROM aws_focus_batches a CROSS JOIN focus_invoice_batches i
    WHERE a.id=?1 AND a.undone_at IS NULL AND i.id=?2 AND i.undone_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM focus_invoice_batches newer WHERE newer.scope_key=i.scope_key
        AND newer.undone_at IS NULL AND newer.delivered_at>i.delivered_at)
  `).bind(awsId,invoiceId).first<ArchivePair>();
  if (!pair) return {state:'unavailable' as const};
  try {
    const rows = JSON.parse(pair.invoiceRows) as FocusInvoiceDataset['rows'];
    // A blank legacy identity could hide a line belonging to any matched invoice in the delivery.
    if (!pair.invoiceIssuer.trim() || !Array.isArray(rows) || rows.length !== pair.invoiceRowCount ||
      rows.some(row=>!row.invoiceId.trim())) return {state:'invalidEvidence' as const};
    const awsRows = await rowsFromAws(pair);
    if (!awsRows) return {state:'invalidEvidence' as const};
    const aws = {id:pair.awsId,executionId:pair.awsExecutionId,billingMonth:pair.awsBillingMonth,createdAt:pair.awsCreatedAt};
    const invoice = {id:pair.invoiceId,issuer:pair.invoiceIssuer,accountId:pair.invoiceAccountId,periodStart:pair.invoicePeriodStart,
      periodEnd:pair.invoicePeriodEnd,deliveredAt:pair.invoiceDeliveredAt};
    const result = compareAwsInvoiceDetail(awsRows,{...invoice,rows});
    return {state:'ready' as const,comparison:{aws,invoice,result}};
  } catch {
    return {state:'invalidEvidence' as const};
  }
}
