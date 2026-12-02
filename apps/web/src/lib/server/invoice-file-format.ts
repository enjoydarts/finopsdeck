import { parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { encodeCsvCell } from './api-format.ts';

export type InvoiceFileFormat = 'csv' | 'json';
export const invoiceFileFields = [
  'issuer', 'billingAccountId', 'invoiceId', 'currency',
  'billingPeriodStart', 'billingPeriodEnd', 'issuedOn', 'billedAmount'
] as const;
export type InvoiceFileField = (typeof invoiceFileFields)[number];
export interface InvoiceInput extends Record<InvoiceFileField, string> {}
export interface InvoiceImportRow {
  row: number;
  invoice: InvoiceInput;
  identity: string;
}
export interface InvoiceFileIssue {
  row: number | null;
  code: 'schema' | 'value' | 'duplicate' | 'existing' | 'empty' | 'limit';
  field?: InvoiceFileField;
}
export const invoiceFileLimits = { bytes: 65536, rows: 100 } as const;
const maxIssues = 50;
const escapedIssuerHeader = 'issuerEscapedV1';
const identityFields = new Set<string>(['issuer', 'billingAccountId', 'invoiceId']);
const currencies = new Set(Intl.supportedValuesOf('currency'));
type Invalid = { state: 'invalid'; issues: InvoiceFileIssue[] };
type Result = { state: 'ready'; rows: InvoiceImportRow[] } | Invalid;
interface RawRow { row: number; value: unknown }

function invalid(code: InvoiceFileIssue['code'], row: number | null = null): Invalid {
  return { state: 'invalid', issues: [{ row, code }] };
}

function hasAllFields(keys: string[]): boolean {
  return keys.length === invoiceFileFields.length && invoiceFileFields.every(key => keys.includes(key));
}

function readCsv(text: string): RawRow[] | Invalid {
  // Match a whole cell and its delimiter, including quoted commas, doubled quotes and embedded newlines.
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|$)/y;
  const rows: RawRow[] = [];
  let headers: string[] | undefined;
  let escapedIdentifiers = false;
  let line = 1;
  let pos = 0;
  while (pos < text.length) {
    const row = line;
    if (rows.length === invoiceFileLimits.rows) return invalid('limit');
    const values: string[] = [];
    let delimiter: string;
    do {
      cell.lastIndex = pos;
      const match = cell.exec(text);
      if (!match) return invalid('schema', row);
      const value = match[1] === undefined ? match[2]! : match[1].replaceAll('""', '"');
      values.push(value);
      line += match[0].split('\n').length - 1;
      pos = cell.lastIndex;
      delimiter = match[3]!;
      if (delimiter === ',' && values.length === invoiceFileFields.length) return invalid('schema', row);
    } while (delimiter === ',');

    if (!headers) {
      escapedIdentifiers = values.includes(escapedIssuerHeader);
      headers = values.map(field => field === escapedIssuerHeader ? 'issuer' : field);
      if (!hasAllFields(headers)) return invalid('schema', row);
    } else {
      const value = values.length === headers.length
        ? Object.fromEntries(headers.map((key, index) => {
            const cell = values[index]!;
            return [key, escapedIdentifiers && identityFields.has(key) && cell.startsWith("'") ? cell.slice(1) : cell];
          }))
        : null;
      rows.push({ row, value });
    }
  }
  return rows;
}

function readJson(text: string): RawRow[] | Invalid {
  try {
    const data = parseLosslessJson(text, { rejectDuplicateKeys: true });
    if (!Array.isArray(data)) return invalid('schema');
    if (data.length > invoiceFileLimits.rows) return invalid('limit');
    return data.map((value, index) => ({ row: index + 1, value }));
  } catch {
    return invalid('schema');
  }
}

function realDate(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith('0000')) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function exactAmount(value: string): boolean {
  return value.length <= 128 && /^-?\d+(?:\.\d+)?$/.test(value);
}

function validatedField(field: InvoiceFileField, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  switch (field) {
    case 'issuer':
    case 'billingAccountId':
    case 'invoiceId': {
      const value = raw.normalize('NFC');
      return value.length > 0 && value.length <= 128 && value.trim() === value &&
        !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) ? value : null;
    }
    case 'currency': return currencies.has(raw) ? raw : null;
    case 'billedAmount': return exactAmount(raw) ? raw : null;
    default: return realDate(raw) ? raw : null;
  }
}

export function invoiceIdentity(invoice: InvoiceInput): string {
  return JSON.stringify([
    invoice.issuer.normalize('NFC').toUpperCase().replaceAll('ẞ','SS').normalize('NFC'),
    invoice.billingAccountId.normalize('NFC'),
    invoice.invoiceId.normalize('NFC')
  ]);
}

export function parseInvoiceFile(format: InvoiceFileFormat, text: string): Result {
  if (text.length > invoiceFileLimits.bytes || new TextEncoder().encode(text).length > invoiceFileLimits.bytes) {
    return invalid('limit');
  }
  const body = text.replace(/^\uFEFF/, '');
  if (!body.trim()) return invalid('empty');
  const input = format === 'csv' ? readCsv(body) : readJson(body);
  if (!Array.isArray(input)) return input;
  if (!input.length) return invalid('empty');

  const issues: InvoiceFileIssue[] = [];
  const rows: InvoiceImportRow[] = [];
  const identities = new Set<string>();
  for (const {row, value} of input) {
    if (issues.length >= maxIssues) break;
    if (!value || typeof value !== 'object' || !hasAllFields(Object.keys(value))) {
      issues.push({row, code: 'schema'});
      continue;
    }
    const raw = value as Record<InvoiceFileField, unknown>;
    const invoice = {} as InvoiceInput;
    for (const field of invoiceFileFields) {
      const parsed = validatedField(field, raw[field]);
      if (parsed === null) issues.push({row, code: 'value', field});
      else invoice[field] = parsed;
    }
    if (invoice.billingPeriodStart && invoice.billingPeriodEnd && invoice.billingPeriodEnd <= invoice.billingPeriodStart) {
      issues.push({row, code: 'value', field: 'billingPeriodEnd'});
    }
    if (invoice.issuer && invoice.billingAccountId && invoice.invoiceId) {
      const identity = invoiceIdentity(invoice);
      if (identities.has(identity)) issues.push({row, code: 'duplicate'});
      identities.add(identity);
      if (!issues.length) rows.push({row, invoice, identity});
    }
  }
  return issues.length ? {state: 'invalid', issues: issues.slice(0, maxIssues)} : {state: 'ready', rows};
}

export function encodeInvoiceFile(format: InvoiceFileFormat, invoices: readonly InvoiceInput[]): string {
  if (format === 'json') {
    return JSON.stringify(invoices.map(invoice => Object.fromEntries(invoiceFileFields.map(field => [field, invoice[field]]))), null, 2);
  }
  const header = invoiceFileFields.map(field =>
    encodeCsvCell(invoices.length && field === 'issuer' ? escapedIssuerHeader : field)).join(',');
  const records = invoices.map(invoice => invoiceFileFields.map(field => {
    const value = invoice[field];
    const cell = identityFields.has(field) && value.startsWith("'") ? "'" + value : value;
    return encodeCsvCell(cell, field === 'billedAmount' && exactAmount(value));
  }).join(','));
  return [header, ...records].join('\r\n') + '\r\n';
}
