import { combineDecimals, decimal, JsonNumber, parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';

export const focusInvoiceLimits = {bytes: 131072, rows: 250} as const;

export interface FocusInvoiceIssue {
  row: number | null;
  code: 'header' | 'value' | 'duplicate' | 'scope' | 'limit' | 'empty';
  column?: string;
}
type Status = 'Open' | 'Issued' | 'Voided';
export interface FocusInvoiceDataset {
  scope: {issuer: string; accountId: string; periodStart: string; periodEnd: string};
  rows: Array<{
    row: number; invoiceId: string; detailId: string; status: Status; category: string;
    currency: string; billedCost: string; paymentCurrency: string | null; paymentCost: string | null;
  }>;
  totals: Array<{currency: string; amount: string}>;
  csvSafe: boolean;
  semanticKey: string;
}
type Invalid = {state: 'invalid'; issues: FocusInvoiceIssue[]};
type Result = Invalid | {state: 'ready'; dataset: FocusInvoiceDataset};

const mandatory = [
  'BilledCost', 'BillingAccountId', 'BillingCurrency', 'BillingPeriodEnd', 'BillingPeriodStart',
  'ChargeCategory', 'InvoiceDetailCreated', 'InvoiceDetailDescription', 'InvoiceDetailGrain',
  'InvoiceDetailId', 'InvoiceDetailLastUpdated', 'InvoiceId', 'InvoiceIssueDate', 'InvoiceIssuerName',
  'InvoiceIssueStatus', 'PaymentDueDate', 'PaymentTerms', 'ReferenceInvoiceId'
];
const optional = ['PaymentCurrency', 'PaymentCurrencyBilledCost', 'PaymentCurrencyInvoiceDetailId', 'PurchaseOrderNumber'];
const known = new Set([...mandatory, ...optional]);
const nullable = new Set(['InvoiceIssueDate', 'PaymentDueDate', 'InvoiceDetailDescription', 'InvoiceDetailGrain', 'PurchaseOrderNumber']);
const grainProperties = new Set(['ContractId', 'RegionId', 'ResourceId', 'ResourceType', 'ServiceName', 'SkuId', 'SkuMeter', 'SkuPriceId', 'SubAccountId']);
const currencies = new Set(Intl.supportedValuesOf('currency').filter(code => code !== 'XDR' && code !== 'XSU'));
const categories = new Set(['Usage', 'Purchase', 'Tax', 'Credit', 'Adjustment']);
const dates = new Set(['BillingPeriodStart', 'BillingPeriodEnd', 'InvoiceDetailCreated', 'InvoiceDetailLastUpdated', 'InvoiceIssueDate', 'PaymentDueDate']);
const formula = /^[\s\p{Cc}\p{Cf}]*[=+@\-＝＋＠－]/u;
const maxIssues = 50;

function invalid(code: FocusInvoiceIssue['code'], row: number | null = null, column?: string): Invalid {
  return {state: 'invalid', issues: [{row, code, ...(column === undefined ? {} : {column})}]};
}

interface RecordLine {row: number; cells: string[]}

function readRecords(text: string): RecordLine[] | Invalid {
  const records: RecordLine[] = [];
  // Consume a complete cell and its separator. An absolute end check also rejects bare trailing CR.
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|(?![\s\S]))/y;
  let line = 1;
  let position = 0;
  while (position < text.length) {
    const row = line;
    if (records.length > focusInvoiceLimits.rows) return invalid('limit', row);
    const cells: string[] = [];
    let delimiter: string;
    do {
      cell.lastIndex = position;
      const match = cell.exec(text);
      if (!match) return invalid(records.length ? 'value' : 'header', row);
      const quoted = match[1];
      if (quoted === undefined) cells.push(match[2]!);
      else {
        cells.push(quoted.replaceAll('""', '"'));
        for (let i = quoted.indexOf('\n'); i >= 0; i = quoted.indexOf('\n', i + 1)) line++;
      }
      delimiter = match[3]!;
      position = cell.lastIndex;
      if (delimiter === '\n' || delimiter === '\r\n') line++;
      if (delimiter === ',' && cells.length >= 64) return invalid('limit', row);
    } while (delimiter === ',');
    records.push({row, cells});
  }
  return records;
}

function validInstant(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) || value.length !== 20) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

function validGrain(value: string): boolean {
  try {
    const object = parseLosslessJson(value, {rejectDuplicateKeys: true});
    if (object === null || typeof object !== 'object' || Array.isArray(object) || object instanceof JsonNumber) return false;
    return Object.entries(object).every(([key, item]) => grainProperties.has(key)
      ? typeof item === 'string'
      : key.startsWith('x_') && (item === null || ['string', 'boolean'].includes(typeof item) || item instanceof JsonNumber));
  } catch { return false; }
}

const numericColumns = new Set(['BilledCost', 'PaymentCurrencyBilledCost']);

function parseAmount(value: string): {amount: string} | {issueCode: 'value' | 'limit'} {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:E(-?\d+))?(?![\s\S])/.exec(value);
  if (!parts) return {issueCode: 'value'};
  if (value.length > 128 || Math.abs(Number(parts[4] ?? 0)) > 100) return {issueCode: 'limit'};
  return {amount: decimal(value.replace(/^(-?)0+(?=\d)/, '$1'))};
}

function headerError(headers: string[]): Invalid | undefined {
  const names = new Set(headers);
  if (names.size !== headers.length || headers.some(name => !known.has(name) && !(name.length > 2 && name.startsWith('x_')))) {
    return invalid('header', 1);
  }
  const missing = mandatory.find(name => !names.has(name));
  if (missing) return invalid('header', 1, missing);
  if (names.has('PaymentCurrency') !== names.has('PaymentCurrencyBilledCost') ||
    (names.has('PaymentCurrencyInvoiceDetailId') && !names.has('PaymentCurrency'))) return invalid('header', 1, 'PaymentCurrency');
}

function validValue(column: string, value: string, instants: Map<string, boolean>): boolean {
  if (value === '') return nullable.has(column);
  if (dates.has(column)) {
    const cached = instants.get(value);
    if (cached !== undefined) return cached;
    const valid = validInstant(value);
    instants.set(value, valid);
    return valid;
  }
  switch (column) {
    case 'InvoiceIssueStatus': return value === 'Open' || value === 'Issued' || value === 'Voided';
    case 'ChargeCategory': return categories.has(value);
    case 'BillingCurrency':
    case 'PaymentCurrency': return currencies.has(value);
    case 'InvoiceDetailGrain': return validGrain(value);
    default: return true;
  }
}

export function parseFocusInvoiceSource(text: string, formulaPattern: RegExp): Invalid | {
  state: 'ready'; dataset: Omit<FocusInvoiceDataset,'semanticKey'>; headers: string[]; records: RecordLine[]
} {
  if (text.length > focusInvoiceLimits.bytes || new TextEncoder().encode(text).length > focusInvoiceLimits.bytes) return invalid('limit');
  const body = text.replace(/^\uFEFF/, '');
  if (!body.trim()) return invalid('empty');
  const records = readRecords(body);
  if (!Array.isArray(records)) return records;
  const headers = records.shift()!.cells;
  const headerIssue = headerError(headers);
  if (headerIssue) return headerIssue;
  if (!records.length) return invalid('empty');

  const issues: FocusInvoiceIssue[] = [];
  const rows: FocusInvoiceDataset['rows'] = [];
  const totals = new Map<string, string>();
  const standardColumns = headers.map(name => known.has(name));
  const amountColumns = headers.map(name => numericColumns.has(name));
  const instants = new Map<string, boolean>();
  const invoiceHeaders = new Map<string, Record<string, string>>();
  const details = new Map<string, {row: number; invoice: string; id: string; billedCost: string;
    sameCurrency: boolean; reference?: string; paymentCost?: string}>();
  let scope: FocusInvoiceDataset['scope'] | undefined;
  let csvSafe = true;
  for (const {row, cells} of records) {
    if (issues.length >= maxIssues) break;
    if (cells.length !== headers.length) {
      issues.push({row, code: 'value'});
      continue;
    }
    const fields: Record<string, string> = {};
    const issue = (column: string, code: FocusInvoiceIssue['code'] = 'value') => issues.push({row, column, code});
    const before = issues.length;
    for (let index = 0; index < headers.length; index++) {
      const name = headers[index]!;
      const value = cells[index]!;
      if (amountColumns[index]) {
        const parsed = parseAmount(value);
        if ('issueCode' in parsed) issue(name, parsed.issueCode);
        else fields[name] = parsed.amount;
      } else {
        if (standardColumns[index]) {
          fields[name] = value;
          if (!validValue(name, value, instants)) issue(name);
        }
        if (csvSafe && formulaPattern.test(value)) csvSafe = false;
      }
    }
    if (issues.length !== before) continue;
    if (fields.BillingPeriodEnd! <= fields.BillingPeriodStart!) issue('BillingPeriodEnd');
    if (fields.InvoiceDetailLastUpdated! < fields.InvoiceDetailCreated!) issue('InvoiceDetailLastUpdated');
    scope ??= {issuer: fields.InvoiceIssuerName!, accountId: fields.BillingAccountId!,
      periodStart: fields.BillingPeriodStart!, periodEnd: fields.BillingPeriodEnd!};
    if (fields.InvoiceIssuerName !== scope.issuer) issue('InvoiceIssuerName', 'scope');
    if (fields.BillingAccountId !== scope.accountId) issue('BillingAccountId', 'scope');
    if (fields.BillingPeriodStart !== scope.periodStart) issue('BillingPeriodStart', 'scope');
    if (fields.BillingPeriodEnd !== scope.periodEnd) issue('BillingPeriodEnd', 'scope');

    const invoice = fields.InvoiceId!;
    const id = fields.InvoiceDetailId!;
    const key = JSON.stringify([invoice, id]);
    if (details.has(key)) issue('InvoiceDetailId', 'duplicate');
    details.set(key, {row, invoice, id, billedCost: fields.BilledCost!, sameCurrency: fields.BillingCurrency === fields.PaymentCurrency,
      reference: fields.PaymentCurrencyInvoiceDetailId, paymentCost: fields.PaymentCurrencyBilledCost});

    const group = invoiceHeaders.get(invoice) ?? {};
    for (const column of ['BillingCurrency','PaymentCurrency','InvoiceIssueStatus','InvoiceIssueDate','PaymentDueDate','PaymentTerms']) {
      const value = fields[column];
      if (!value) continue;
      if (group[column] !== undefined && group[column] !== value) issue(column);
      group[column] = value;
    }
    invoiceHeaders.set(invoice, group);
    if (issues.length !== before) continue;
    const currency = fields.BillingCurrency!;
    if (fields.InvoiceIssueStatus === 'Issued') {
      totals.set(currency, combineDecimals(totals.get(currency) ?? '0', fields.BilledCost!, 'add'));
    }
    rows.push({row, invoiceId: invoice, detailId: id, status: fields.InvoiceIssueStatus as Status,
      category: fields.ChargeCategory!, currency, billedCost: fields.BilledCost!,
      paymentCurrency: fields.PaymentCurrency ?? null, paymentCost: fields.PaymentCurrencyBilledCost ?? null});
  }

  const sameCurrencyGroups = new Map<string, string>();
  for (const {row, invoice, id, billedCost, sameCurrency, reference, paymentCost} of details.values()) {
    if (issues.length >= maxIssues) break;
    if (reference === undefined) {
      if (sameCurrency && paymentCost !== billedCost) issues.push({row, code: 'value', column: 'PaymentCurrencyBilledCost'});
      continue;
    }
    const targetKey = JSON.stringify([invoice, reference]);
    const target = details.get(targetKey);
    if (!target || target.reference !== reference || (paymentCost !== '0' && reference !== id)) {
      issues.push({row, code: 'value', column: 'PaymentCurrencyInvoiceDetailId'});
    } else if (sameCurrency) {
      sameCurrencyGroups.set(targetKey, combineDecimals(sameCurrencyGroups.get(targetKey) ?? '0', billedCost, 'add'));
    }
  }
  if (!issues.length) {
    for (const [key, billedTotal] of sameCurrencyGroups) {
      const target = details.get(key)!;
      const difference = combineDecimals(billedTotal, target.paymentCost!, 'subtract');
      if (!/^0(?:\.0+)?$/.test(difference)) {
        issues.push({row: target.row, code: 'value', column: 'PaymentCurrencyBilledCost'});
        if (issues.length >= maxIssues) break;
      }
    }
  }
  if (issues.length) return {state: 'invalid', issues: issues.slice(0, maxIssues)};
  return {state: 'ready', headers, records, dataset: {scope: scope!, rows, csvSafe,
    totals: [...totals.keys()].sort().map(currency => ({currency, amount: totals.get(currency)!}))}};
}

export function parseFocusInvoiceCsv(text: string): Result {
  const result = parseFocusInvoiceSource(text, formula);
  if (result.state === 'invalid') return result;
  const {headers, records, dataset} = result;
  const sortedColumns = [...headers].sort();
  const indexes = sortedColumns.map(name => headers.indexOf(name));
  const billed = sortedColumns.indexOf('BilledCost');
  const payment = sortedColumns.indexOf('PaymentCurrencyBilledCost');
  const semanticRows = records.map(({cells}, i) => {
    const values = indexes.map(index => cells[index]!);
    values[billed] = dataset.rows[i]!.billedCost;
    if (payment >= 0) values[payment] = dataset.rows[i]!.paymentCost!;
    return values;
  });
  const invoices = sortedColumns.indexOf('InvoiceId');
  const lineItems = sortedColumns.indexOf('InvoiceDetailId');
  semanticRows.sort((a,b) => a[invoices] === b[invoices] ? (a[lineItems]! < b[lineItems]! ? -1 : 1) : (a[invoices]! < b[invoices]! ? -1 : 1));
  return {state: 'ready', dataset: {...dataset, semanticKey: JSON.stringify([sortedColumns, semanticRows])}};
}
