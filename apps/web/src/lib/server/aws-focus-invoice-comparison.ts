import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { AwsFocusRow } from './aws-focus-format.ts';
import type { FocusInvoiceDataset } from './focus-invoice-format.ts';

type InvoiceLine = FocusInvoiceDataset['rows'][number];
type InvoiceSnapshot = FocusInvoiceDataset['scope'] & {rows:readonly InvoiceLine[]};
export type AwsInvoiceReconcileRow = Pick<AwsFocusRow,'billingAccountId'|'billingStart'|'billingEnd'|'invoiceId'|
  'invoiceIssuerName'|'currency'|'chargeCategory'|'billed'>;
type Amounts = {total:string; nonTax:string|null; tax:string|null};
type Totals = Amounts & {lines:number};
type Sides = {invoice:Totals|null; aws:Totals|null};
interface InvoiceGroup {
  status:InvoiceLine['status']|null;
  currencies:Map<string,Sides>;
}
export interface AwsInvoiceComparisonRow extends Sides {
  invoiceId:string;
  currency:string;
  invoiceStatus:InvoiceLine['status']|null;
  state:'matched'|'different'|'missingInvoice'|'missingAws'|'identityUnknown'|'currencyMismatch'|'notIssued';
  delta:Amounts|null;
}
type Result = {state:'scope'} | {state:'ready'; rows:AwsInvoiceComparisonRow[]; unassignedRows:number};

function accumulate(groups:Map<string,InvoiceGroup>, id:string, currency:string, side:keyof Sides,
  category:string, amount:string, status:InvoiceLine['status']|null) {
  let group = groups.get(id);
  if (!group) {
    group = {status,currencies:new Map()};
    groups.set(id,group);
  }
  let sides = group.currencies.get(currency);
  if (!sides) {
    sides = {aws:null,invoice:null};
    group.currencies.set(currency,sides);
  }
  const totals = sides[side] ??= {total:'0',nonTax:null,tax:null,lines:0};
  const component = category === 'Tax' ? 'tax' : 'nonTax';
  totals[component] = addDecimal(totals[component] ?? '0',amount);
  totals.total = addDecimal(totals.total,amount);
  totals.lines++;
}

function classify(group:InvoiceGroup, {aws,invoice}:Sides, uncertain:boolean):Pick<AwsInvoiceComparisonRow,'state'|'delta'> {
  if (group.status === 'Open' || group.status === 'Voided') return {state:'notIssued',delta:null};
  if (uncertain) return {state:'identityUnknown',delta:null};
  if (group.currencies.size > 1) return {state:'currencyMismatch',delta:null};
  if (!invoice) return {state:'missingInvoice',delta:null};
  if (!aws) return {state:'missingAws',delta:null};
  const delta = {
    total:subtractDecimal(aws.total,invoice.total),
    nonTax:aws.nonTax !== null && invoice.nonTax !== null ? subtractDecimal(aws.nonTax,invoice.nonTax) : null,
    tax:aws.tax !== null && invoice.tax !== null ? subtractDecimal(aws.tax,invoice.tax) : null
  };
  // Each side has at least one observed category. With no overlap the sources classify their entire totals differently.
  const oppositeCategories = delta.tax === null && delta.nonTax === null && (aws.total !== '0' || invoice.total !== '0');
  const different = oppositeCategories || Object.values(delta).some(value => value !== null && value !== '0');
  return {state:different ? 'different' : 'matched',delta};
}

export function compareAwsInvoiceDetail(awsRows:readonly AwsInvoiceReconcileRow[], invoice:InvoiceSnapshot):Result {
  const groups = new Map<string,InvoiceGroup>();
  for (const line of invoice.rows) {
    accumulate(groups,line.invoiceId,line.currency,'invoice',line.category,line.billedCost,line.status);
  }

  let foundScope = false;
  let unassignedRows = 0;
  let missingInvoiceId = false;
  const missingIssuerIds = new Set<string>();
  for (const row of awsRows) {
    if (row.billingAccountId !== invoice.accountId || row.billingStart !== invoice.periodStart || row.billingEnd !== invoice.periodEnd) continue;
    foundScope = true;
    if (row.invoiceIssuerName !== null && row.invoiceIssuerName !== invoice.issuer) continue;
    if (row.invoiceId === null || row.invoiceIssuerName === null) {
      unassignedRows++;
      if (row.invoiceId === null) missingInvoiceId = true;
      else missingIssuerIds.add(row.invoiceId);
      continue;
    }
    accumulate(groups,row.invoiceId,row.currency,'aws',row.chargeCategory,row.billed,null);
  }
  if (!foundScope) return {state:'scope'};

  const rows:AwsInvoiceComparisonRow[] = [];
  for (const invoiceId of [...groups.keys()].sort()) {
    const group = groups.get(invoiceId)!;
    const uncertain = missingInvoiceId || missingIssuerIds.has(invoiceId);
    for (const currency of [...group.currencies.keys()].sort()) {
      const sides = group.currencies.get(currency)!;
      rows.push({invoiceId,currency,invoiceStatus:group.status,...sides,...classify(group,sides,uncertain)});
    }
  }
  return {state:'ready',rows,unassignedRows};
}
