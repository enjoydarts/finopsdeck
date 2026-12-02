import { combineDecimals, decimal, JsonNumber, parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';

export const gcpBillingLimits = {bytes:393216, parts:12, rows:1000} as const;
export interface GcpBillingSource {
  parts:{name:string; text:string}[];
  accountId:string;
  invoiceMonth:string;
  expectedRows:number;
  capturedAt:string;
}
export interface GcpBillingIssue {
  code:'scope' | 'source' | 'date' | 'parts' | 'rows' | 'format' | 'value' | 'limit';
  file?:string;
  row?:number;
  column?:string;
}
export interface GcpBillingTotal {currency:string; gross:string; credits:string; net:string}
export interface GcpBillingRow extends GcpBillingTotal {
  file:string; row:number;
  costType:'regular' | 'tax' | 'adjustment' | 'rounding_error';
  service:string | null; sku:string | null; project:string | null;
  usageStart:string; usageEnd:string; exportTime:string;
}
export interface GcpBillingDataset {
  scope:{accountId:string; invoiceMonth:string};
  capturedAt:string; rows:GcpBillingRow[]; totals:GcpBillingTotal[]; parts:{name:string}[];
  semanticKey:string;
}
type Result = {state:'ready'; dataset:GcpBillingDataset} | {state:'invalid'; issues:GcpBillingIssue[]};
type Position = Omit<GcpBillingIssue,'code'>;
const currencies = new Set(Intl.supportedValuesOf('currency'));
const encoder = new TextEncoder();

class FormatError extends Error {
  readonly issue:GcpBillingIssue;
  constructor(issue:GcpBillingIssue) { super(issue.code); this.issue = issue; }
}
function reject(code:GcpBillingIssue['code'], position:Position = {}):never {
  throw new FormatError({code,...position});
}
function isRecord(value:unknown):value is Record<string,unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof JsonNumber);
}
export function isGcpBillingPartName(name:unknown):name is string {
  return typeof name === 'string' && name.length <= 128 && /^[a-z0-9][a-z0-9._-]*\.(?:json|jsonl|ndjson)(?![\s\S])/i.test(name);
}

// Validate wall-clock fields before using the text for microsecond-precise comparisons.
export function normalizeGcpBillingTimestamp(value:unknown):string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d\d-\d\d)([T ])(\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z| UTC)(?![\s\S])/.exec(value);
  if (!match || value.startsWith('0000') || (match[2] === 'T') !== (match[5] === 'Z')) return null;
  const seconds = match[1] + 'T' + match[3];
  const time = Date.parse(seconds + 'Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0,19) !== seconds) return null;
  return seconds + '.' + (match[4] ?? '').padEnd(6,'0') + 'Z';
}
function accountId(value:unknown):string | null {
  return typeof value === 'string' && /^[a-z0-9]{6}(?:-[a-z0-9]{6}){2}(?![\s\S])/i.test(value) ? value.toUpperCase() : null;
}
function add(left:string, right:string):string {
  if (left === '0') return right;
  if (right === '0') return left;
  const sum = combineDecimals(left,right,'add');
  return sum.includes('.') ? sum.replace(/0+$/,'').replace(/\.$/,'') : sum;
}
function amount(value:unknown, position:Position):string {
  const token = value instanceof JsonNumber ? value.source : value;
  if (typeof token !== 'string' || /\s/.test(token)) reject('value',position);
  if (token.length > 128) reject('limit',position);
  const exponent = /[eE]([+-]?\d+)$/.exec(token);
  if (exponent && Math.abs(Number(exponent[1])) > 100) reject('limit',position);
  try { return decimal(token); }
  catch { reject('value',position); }
}
function creditsAmount(value:unknown, position:Position):string {
  if (!Array.isArray(value)) reject('value',{...position,column:'credits'});
  let sum = '0';
  for (const [index,credit] of value.entries()) {
    const field = {...position,column:`credits[${index}].amount`};
    if (!isRecord(credit)) reject('value',field);
    sum = add(sum,amount(credit.amount,field));
  }
  return sum;
}
function dimension(record:Record<string,unknown>, name:'service'|'sku'|'project', position:Position):string | null {
  const value = record[name];
  if (value == null) return null;
  if (!isRecord(value)) reject('value',{...position,column:name});
  const keys = name === 'project' ? ['id'] : ['description','id'];
  let label:string | null = null;
  for (const key of keys) {
    const part = value[key];
    if (part == null) continue;
    if (typeof part !== 'string') reject('value',{...position,column:name+'.'+key});
    if (!label && part.trim()) label = part;
  }
  return label;
}

// Encode real JSON values as JSON. JsonNumber.source is validated by the native parser
// and emitted unquoted, so even unrecognized numeric fields remain distinct from strings.
function canonicalJson(value:unknown, position:Position, depth = 0):string {
  if (depth > 64) reject('limit',position);
  if (value instanceof JsonNumber) return value.source;
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item,position,depth+1)).join(',') + ']';
  if (isRecord(value)) return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key],position,depth+1)).join(',') + '}';
  return JSON.stringify(value);
}
function normalizeRow(record:Record<string,unknown>, scope:GcpBillingDataset['scope'], capturedAt:string, file:string, row:number):GcpBillingRow {
  const position = {file,row};
  // Google includes the top-level resource dimension in its separate Detailed export.
  if (Object.hasOwn(record,'resource')) reject('source',{...position,column:'resource'});
  if (accountId(record.billing_account_id) !== scope.accountId) reject('scope',{...position,column:'billing_account_id'});
  if (!isRecord(record.invoice) || record.invoice.month !== scope.invoiceMonth) reject('scope',{...position,column:'invoice.month'});
  const costType = record.cost_type;
  if (costType !== 'regular' && costType !== 'tax' && costType !== 'adjustment' && costType !== 'rounding_error') {
    reject('value',{...position,column:'cost_type'});
  }
  const currency = record.currency;
  if (typeof currency !== 'string' || !currencies.has(currency)) reject('value',{...position,column:'currency'});
  const timestamp = (column:string) => normalizeGcpBillingTimestamp(record[column]) ?? reject('date',{...position,column});
  const usageStart = timestamp('usage_start_time');
  const usageEnd = timestamp('usage_end_time');
  const exportTime = timestamp('export_time');
  if (usageEnd < usageStart || (costType === 'regular' && usageEnd === usageStart)) reject('date',{...position,column:'usage_end_time'});
  if (exportTime > capturedAt) reject('date',{...position,column:'export_time'});
  const gross = amount(record.cost,{...position,column:'cost'});
  const credits = creditsAmount(record.credits,position);
  return {...position,currency,costType,gross,credits,net:add(gross,credits),usageStart,usageEnd,exportTime,
    service:dimension(record,'service',position),sku:dimension(record,'sku',position),project:dimension(record,'project',position)};
}
function totalsByCurrency(rows:GcpBillingRow[]):GcpBillingTotal[] {
  const totals = new Map<string,GcpBillingTotal>();
  for (const row of rows) {
    const total = totals.get(row.currency) ?? {currency:row.currency,gross:'0',credits:'0',net:'0'};
    total.gross = add(total.gross,row.gross);
    total.credits = add(total.credits,row.credits);
    totals.set(row.currency,total);
  }
  for (const total of totals.values()) total.net = add(total.gross,total.credits);
  return [...totals.keys()].sort().map(key => totals.get(key)!);
}
function readExport(source:GcpBillingSource):GcpBillingDataset {
  const account = accountId(source?.accountId);
  if (!account) reject('scope',{column:'billing_account_id'});
  const month = source.invoiceMonth;
  if (typeof month !== 'string' || !/^\d{4}-?(?:0[1-9]|1[012])(?![\s\S])/.test(month) || month.startsWith('0000')) {
    reject('scope',{column:'invoice.month'});
  }
  const scope = {accountId:account,invoiceMonth:month.replace('-','')};
  const capturedAt = normalizeGcpBillingTimestamp(source.capturedAt) ?? reject('date',{column:'capturedAt'});
  if (!Number.isSafeInteger(source.expectedRows) || source.expectedRows < 1) reject('rows');
  if (source.expectedRows > gcpBillingLimits.rows) reject('limit');
  if (!Array.isArray(source.parts) || !source.parts.length) reject('parts');
  if (source.parts.length > gcpBillingLimits.parts) reject('limit');
  const names = new Set<string>();
  const rows:GcpBillingRow[] = [];
  const semanticRows:string[] = [];
  let remaining:number = gcpBillingLimits.bytes;
  for (const part of source.parts) {
    if (!part || !isGcpBillingPartName(part.name) || typeof part.text !== 'string' || names.has(part.name)) reject('parts');
    const {name:file,text} = part;
    names.add(file);
    if (text.length > remaining) reject('limit',{file});
    remaining -= encoder.encode(text).length;
    if (remaining < 0) reject('limit',{file});
    if (/\p{Cs}/u.test(text)) reject('format',{file});
    const lines = text.replace(/^\uFEFF/,'').split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    for (const [index,line] of lines.entries()) {
      const position = {file,row:index+1};
      if (rows.length >= gcpBillingLimits.rows) reject('limit',position);
      let value:unknown;
      try { value = parseLosslessJson(line,{rejectDuplicateKeys:true}); }
      catch { reject('format',position); }
      if (!isRecord(value)) reject('format',position);
      rows.push(normalizeRow(value,scope,capturedAt,file,position.row));
      semanticRows.push(canonicalJson(value,position));
    }
  }
  if (rows.length !== source.expectedRows) reject('rows');
  return {scope,capturedAt,rows,totals:totalsByCurrency(rows),parts:[...names].map(name => ({name})),
    semanticKey:'[' + semanticRows.sort().join(',') + ']'};
}
export function parseGcpBillingExport(source:GcpBillingSource):Result {
  try { return {state:'ready',dataset:readExport(source)}; }
  catch (error) {
    if (error instanceof FormatError) return {state:'invalid',issues:[error.issue]};
    throw error;
  }
}
