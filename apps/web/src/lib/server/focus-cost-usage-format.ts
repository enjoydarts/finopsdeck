import {combineDecimals} from '../../../../../packages/plugin-sdk/src/validation.ts';
import {focusCsvFormula, readFocusCsvRecords, type RecordLine} from './focus-csv-syntax.ts';
import {
  checkFocusCostUsageHeaders, checkFocusCostUsageRow, createFocusCostUsageDatasetChecker, focusCostUsageColumns,
  focusCostUsageNumericColumns, focusCostUsageRuleRevision, summarizeFocusCostUsageApplicability,
  type FocusCostUsageApplicability
} from './focus-cost-usage-rules.ts';

export const focusCostUsageLimits = {
  bytes: 128 * 1024, rows: 250, columns: 80, issues: 50
} as const;

const moneyColumns = ['BilledCost','EffectiveCost','ListCost','ContractedCost'] as const;
type Total = {currency: string} & Record<typeof moneyColumns[number], string>;

export interface FocusCostUsageIssue {
  row: number | null;
  code: 'header' | 'value' | 'scope' | 'limit' | 'empty';
  column?: string;
  rule?: string;
}
export interface FocusCostUsageDataset {
  scope: {issuer: string; accountId: string; periodStart: string; periodEnd: string};
  headers: string[];
  rows: RecordLine[];
  totals: Total[];
  csvSafe: boolean;
  semanticKey: string;
  validation: {revision: string; applicability: ReturnType<typeof summarizeFocusCostUsageApplicability>};
}
type Result = {state: 'invalid'; issues: FocusCostUsageIssue[]} | {state: 'ready'; dataset: FocusCostUsageDataset};

const scopeColumns = ['InvoiceIssuerName','BillingAccountId','BillingPeriodStart','BillingPeriodEnd'] as const;

// Decode UTF-8 bytes with fatal:true and ignoreBOM:true before calling. Keep that source for byte-identical downloads.
export function parseFocusCostUsageCsv(source: string, applicability?: FocusCostUsageApplicability): Result {
  if (source.length > focusCostUsageLimits.bytes || new TextEncoder().encode(source).byteLength > focusCostUsageLimits.bytes) {
    return {state:'invalid', issues:[{row:null,code:'limit'}]};
  }
  if (!source.isWellFormed()) return {state:'invalid',issues:[{row:null,code:'value'}]};
  const records = readFocusCsvRecords(source.replace(/^\uFEFF/, ''), focusCostUsageLimits.rows, focusCostUsageLimits.columns);
  if (!Array.isArray(records)) return records;
  const header = records.shift();
  if (!header) return {state:'invalid',issues:[{row:null,code:'empty'}]};
  const headers = header.cells;
  const headerIssue = checkFocusCostUsageHeaders(headers, applicability);
  if (headerIssue) return {state:'invalid',issues:[{row:header.row,...headerIssue}]};
  if (!records.length) return {state:'invalid',issues:[{row:null,code:'empty'}]};

  const sortedColumns = [...headers].sort();
  const sortedIndexes = sortedColumns.map(column => headers.indexOf(column));
  const standardIndexes = headers.flatMap((column,index) => Object.hasOwn(focusCostUsageColumns,column) ? [index] : []);
  const textIndexes = headers.flatMap((column,index) => focusCostUsageNumericColumns.has(column) ? [] : [index]);
  const scopeIndexes = scopeColumns.map(column => headers.indexOf(column));
  const currencyIndex = headers.indexOf('BillingCurrency');
  const checkDatasetRow = createFocusCostUsageDatasetChecker();
  const issues: FocusCostUsageIssue[] = [];
  const semanticRows: string[] = [];
  const totals = new Map<string,Total>();
  let scopeValues: string[] | undefined;
  let csvSafe = headers.every(header => !focusCsvFormula.test(header));

  for (const {row,cells} of records) {
    if (issues.length >= focusCostUsageLimits.issues) break;
    if (cells.length !== headers.length) {
      issues.push({row,code:'value'});
      continue;
    }
    const fields: Record<string,string> = {};
    for (const index of standardIndexes) fields[headers[index]!] = cells[index]!;
    const decimals = new Map<string,string>();
    const ruleIssue = checkFocusCostUsageRow(fields, applicability, decimals);
    if (ruleIssue) {
      const code = ruleIssue.rule === 'finopsdeck-decimal-bound' ? 'limit' : ruleIssue.code;
      issues.push({row,...ruleIssue,code});
      continue;
    }
    const values = scopeIndexes.map(index => cells[index]!);
    const conflict = values.findIndex((value,index) => value === '' || (scopeValues && value !== scopeValues[index]));
    if (conflict >= 0) {
      issues.push({row,column:scopeColumns[conflict]!,code:'scope'});
      continue;
    }
    scopeValues ??= values;
    const datasetIssue = checkDatasetRow(fields);
    if (datasetIssue) {
      issues.push({row,...datasetIssue});
      continue;
    }
    if (csvSafe) csvSafe = !textIndexes.some(index => focusCsvFormula.test(cells[index]!));
    semanticRows.push(JSON.stringify(sortedIndexes.map(index => decimals.get(headers[index]!) ?? cells[index]!)));

    const currency = cells[currencyIndex]!;
    const total = totals.get(currency) ?? {currency, BilledCost:'0', EffectiveCost:'0', ListCost:'0', ContractedCost:'0'};
    for (const column of moneyColumns) total[column] = combineDecimals(total[column], decimals.get(column)!, 'add');
    totals.set(currency,total);
  }
  if (issues.length) return {state:'invalid',issues};
  const [issuer,accountId,periodStart,periodEnd] = scopeValues!;
  return {state:'ready',dataset:{
    scope:{issuer:issuer!,accountId:accountId!,periodStart:periodStart!,periodEnd:periodEnd!},
    headers,rows:records, csvSafe, totals:[...totals.keys()].sort().map(currency => totals.get(currency)!),
    // Each element is already JSON. Keep repeats and avoid re-escaping potentially large text cells.
    semanticKey:'[' + JSON.stringify(sortedColumns) + ',[' + semanticRows.sort().join(',') + ']]',
    validation:{revision:focusCostUsageRuleRevision,applicability:summarizeFocusCostUsageApplicability(applicability)}
  }};
}
