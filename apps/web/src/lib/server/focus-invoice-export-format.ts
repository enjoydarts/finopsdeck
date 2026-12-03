import {combineDecimals} from '../../../../../packages/plugin-sdk/src/validation.ts';
import {parseFocusInvoiceSource} from './focus-invoice-format.ts';

export const focusInvoiceExportLimits = {batches: 8, bytes: 262144, rows: 500} as const;

type Period = {id: string; periodStart: string; periodEnd: string};
export type FocusInvoiceExportResult =
  | {state: 'invalid' | 'scope' | 'overlap' | 'columns' | 'invoiceConflict' | 'unsafe' | 'limit'}
  | {state: 'ready'; csv: string; summary: {
    issuer: string; accountId: string; periods: Period[]; rowCount: number; totals: {currency: string; amount: string}[]
  }};

// CSV readers can treat any of these delimiters as a new cell, even inside a quoted value.
// Exclude delimiters from the prefix so each segment is scanned at most once.
const formula = /(?:^|[;,\t\r\n])(?:(?![\t\r\n])[\s\p{Cc}\p{Cf}"'])*[=+@\-＝＋＠－]/u;
const encoder = new TextEncoder();
const alphabetical = new Intl.Collator('en');

function compareColumns(left: string, right: string): number {
  const group = Number(left.startsWith('x_')) - Number(right.startsWith('x_'));
  return group || alphabetical.compare(left,right) || (left < right ? -1 : Number(left > right));
}

function csvLine(cells: string[]): string {
  return cells.map(value => /[",\r\n]/.test(value) ? '"' + value.replaceAll('"','""') + '"' : value).join(',') + '\r\n';
}

export function buildFocusInvoiceExport(sources: readonly {id: string; source: string}[]): FocusInvoiceExportResult {
  if (!sources.length) return {state: 'invalid'};
  if (sources.length > focusInvoiceExportLimits.batches) return {state: 'limit'};

  const batches: {period: Period; csv: string; invoices: Set<string>}[] = [];
  const totals = new Map<string,string>();
  let scope: {issuer: string; accountId: string} | undefined;
  let columns: string[] = [];
  let header = '';
  let bytes = 0;
  let rowCount = 0;
  for (const {id, source} of sources) {
    const parsed = parseFocusInvoiceSource(source, formula);
    if (parsed.state === 'invalid') {
      return {state: parsed.issues.some(issue => issue.code === 'limit') ? 'limit' : 'invalid'};
    }
    const {headers, records, dataset} = parsed;
    rowCount += records.length;
    if (rowCount > focusInvoiceExportLimits.rows) return {state: 'limit'};

    const {issuer, accountId, periodStart, periodEnd} = dataset.scope;
    scope ??= {issuer, accountId};
    if (issuer !== scope.issuer || accountId !== scope.accountId) return {state: 'scope'};

    const positions = new Map(headers.map((name,index) => [name,index]));
    if (!columns.length) {
      columns = [...headers].sort(compareColumns);
      header = csvLine(columns);
      bytes = encoder.encode(header).length;
    }
    if (headers.length !== columns.length || columns.some(name => !positions.has(name))) return {state: 'columns'};
    if (!dataset.csvSafe || headers.some(name => formula.test(name))) return {state: 'unsafe'};

    const indexes = columns.map(name => positions.get(name)!);
    const csv = records.map(({cells}) => csvLine(indexes.map(index => cells[index]!))).join('');
    bytes += encoder.encode(csv).length;
    if (bytes > focusInvoiceExportLimits.bytes) return {state: 'limit'};
    batches.push({period: {id, periodStart, periodEnd}, csv, invoices: new Set(dataset.rows.map(row => row.invoiceId))});
    for (const {currency, amount} of dataset.totals) {
      totals.set(currency, combineDecimals(totals.get(currency) ?? '0', amount, 'add'));
    }
  }

  batches.sort((a,b) => a.period.periodStart.localeCompare(b.period.periodStart));
  let previousEnd = '';
  const seen = new Set<string>();
  for (const {period, invoices} of batches) {
    if (period.periodStart < previousEnd) return {state: 'overlap'};
    previousEnd = period.periodEnd;
    for (const invoice of invoices) {
      if (seen.has(invoice)) return {state: 'invoiceConflict'};
      seen.add(invoice);
    }
  }
  return {state: 'ready', csv: header + batches.map(batch => batch.csv).join(''), summary: {
    ...scope!, periods: batches.map(batch => batch.period), rowCount,
    totals: [...totals.keys()].sort().map(currency => ({currency, amount: totals.get(currency)!}))
  }};
}
