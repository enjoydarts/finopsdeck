import { decimal, JsonNumber, parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { formatDecimal, parseDecimal, type Decimal } from '../../../../../packages/pricing/src/decimal.ts';

export const awsFocusLimits = {manifestBytes:16384, bytes:262144, compressedBytes:294912, parts:12, rows:1000, columns:80, groups:64} as const;
export const awsFocusCostUsageExportLimits = {batches:3, rows:3*awsFocusLimits.rows, bytes:3*awsFocusLimits.bytes} as const;
export interface AwsFocusSource {manifest:string; parts:{name:string; text:string}[]}
export interface AwsFocusS3Selection {
  bucket:string; key:string; directory:string; exportName:string; billingMonth:string; run:string;
}
export interface AwsFocusIssue {
  code:'manifest' | 'version' | 'scope' | 'parts' | 'rows' | 'header' | 'value' | 'limit' | 'bytes';
  file?:string;
  row?:number;
  column?:string;
}
interface Costs {billed:string; effective:string; contracted:string; list:string}
interface BillingPeriod {billingAccountId:string; currency:string; billingStart:string; billingEnd:string}
export interface AwsFocusRow extends BillingPeriod, Costs {
  file:string; row:number; subAccountId:string | null; invoiceId:string | null; invoiceIssuerName:string | null;
  service:string | null; resourceId:string | null; chargeStart:string; chargeEnd:string;
  chargeCategory:string; chargeClass:string | null;
}
export interface AwsFocusTotal extends BillingPeriod, Costs {lines:number}
export interface AwsFocusDataset {
  scope:{exportArn:string; billingMonth:string}; executionId:string; dataVersion:'1.2';
  rows:AwsFocusRow[]; totals:AwsFocusTotal[]; parts:{name:string; csvSafe:boolean}[];
}
export interface AwsFocusCostUsageExportMonth {
  billingMonth:string; executionId:string; rowCount:number; totals:AwsFocusTotal[];
}
type CostUsageExportInvalid = {
  state:'invalid'; reason:'selection' | 'scope' | 'duplicate_month' | 'columns' | 'value' | 'unsafe_csv' | 'limit';
  billingMonth?:string; issue?:AwsFocusIssue;
};
export type AwsFocusCostUsageExportResult = {
  state:'ready'; exportArn:string; csv:string; months:AwsFocusCostUsageExportMonth[]; rowCount:number; bytes:number;
} | CostUsageExportInvalid;
type Result = {state:'ready'; dataset:AwsFocusDataset} | {state:'invalid'; issues:AwsFocusIssue[]};
type Position = Omit<AwsFocusIssue,'code'>;
class FormatError extends Error {
  readonly issue:AwsFocusIssue;
  constructor(issue:AwsFocusIssue) { super(issue.code); this.issue = issue; }
}
class UnsafeCsvError extends FormatError {}
function reject(code:AwsFocusIssue['code'], position:Position = {}):never {
  throw new FormatError({code,...position});
}

const costNames = ['BilledCost','EffectiveCost','ContractedCost','ListCost'];
const timeNames = ['BillingPeriodStart','BillingPeriodEnd','ChargePeriodStart','ChargePeriodEnd'];
const versionColumns = ['BillingAccountType','CapacityReservationStatus','x_ServiceCode'];
const required = [...costNames,...timeNames,'BillingAccountId','BillingCurrency','SubAccountId','InvoiceId',
  'ChargeCategory','ChargeClass','ServiceName','ResourceId'];
// The other 13 FOCUS 1.2 mandatory Cost and Usage columns are already required at import.
const costUsageRequired = ['BillingAccountName','ChargeDescription','InvoiceIssuerName','PricingQuantity','PricingUnit',
  'ProviderName','PublisherName','ServiceCategory'];
// Types from the AWS FOCUS_1_2_AWS dictionary. Exports may project a subset of native columns.
const numeric = new Set([...costNames,'CommitmentDiscountQuantity','ConsumedQuantity','ContractedUnitPrice',
  'ListUnitPrice','PricingCurrencyContractedUnitPrice','PricingCurrencyEffectiveCost','PricingCurrencyListUnitPrice','PricingQuantity']);
const nativeStrings = ['AvailabilityZone','BillingAccountId','BillingAccountName','BillingCurrency','CapacityReservationId',
  'ChargeCategory','ChargeClass','ChargeDescription','ChargeFrequency','CommitmentDiscountCategory','CommitmentDiscountId',
  'CommitmentDiscountName','CommitmentDiscountStatus','CommitmentDiscountType','CommitmentDiscountUnit','ConsumedUnit',
  'InvoiceId','InvoiceIssuerName','PricingCategory','PricingCurrency','PricingUnit','ProviderName','PublisherName',
  'RegionId','RegionName','ResourceId','ResourceName','ResourceType','ServiceCategory','ServiceName','ServiceSubcategory',
  'SkuId','SkuMeter','SkuPriceId','SubAccountId','SubAccountName','SubAccountType','x_Operation',...versionColumns];
const nativeTypes = new Map<string,string>([
  ...nativeStrings.map(name=>[name,'string'] as const),
  ...Array.from(numeric,name=>[name,'double'] as const),
  ...timeNames.map(name=>[name,'timestamp_milliseconds'] as const),
  ['Tags','map<string,string>'],['SkuPriceDetails','map<string,string>'],['x_Discounts','map<string,double>']
]);
const currencies = new Set(Intl.supportedValuesOf('currency'));
const categories = new Set(['Usage','Purchase','Tax','Credit','Adjustment']);
const serviceCategories = new Set(['AI and Machine Learning','Analytics','Business Applications','Compute','Databases',
  'Developer Tools','Multicloud','Identity','Integration','Internet of Things','Management and Governance','Media',
  'Migration','Mobile','Networking','Security','Storage','Web','Other']);
// A spreadsheet may use any of these separators. The prefix stops at the next separator.
const formula = /(?:^|[;,\t\r\n])(?:(?![\t\r\n])[\s\p{Cc}\p{Cf}"'])*[=+@\-＝＋＠－]/u;
const unsupportedCsvControl = /(?![\t\r\n])\p{Cc}/u;
const encoder = new TextEncoder();
const account = /^[0-9]{12}(?![\s\S])/;
// Data Exports IAM resource identifiers are <export-name>-<UUID>.
const exportArnPattern = /^arn:aws(?:-[a-z0-9-]+)?:bcm-data-exports:[a-z0-9-]+:[0-9]{12}:export\/([A-Za-z0-9_-]{1,128})-[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}(?![\s\S])/;
const chunkPattern = /^([A-Za-z0-9_-]{1,128})-(?!00000)(\d{5})\.csv\.gz(?![\s\S])/;
export function isAwsFocusPartName(value:unknown):value is string {
  return typeof value === 'string' && chunkPattern.test(value);
}
function bytes(text:string, budget:number):number {
  if (text.length > budget) reject('limit');
  if (/\p{Cs}/u.test(text)) reject('bytes');
  const length = encoder.encode(text).length;
  if (length > budget) reject('limit');
  return length;
}
function record(value:unknown):Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof JsonNumber) reject('manifest');
  return value as Record<string,unknown>;
}

function readColumns(value:unknown, explicitVersion:boolean):string[] {
  if (!Array.isArray(value) || !value.length) reject('header');
  if (value.length > awsFocusLimits.columns) reject('limit');
  const columns = value.map(entry=>{
    const {name,type} = record(entry);
    if (typeof name !== 'string' || !nativeTypes.has(name)) reject('header');
    if (typeof type !== 'string' || type.length > 64 || nativeTypes.get(name) !== type.toLowerCase().trim().replace(/\s*([<>,])\s*/g,'$1')) {
      reject('header',{column:name});
    }
    return name;
  });
  const names = new Set(columns);
  if (names.size !== columns.length) reject('header');
  if (!explicitVersion) {
    for (const column of versionColumns) if (!names.has(column)) reject('version',{column});
  }
  for (const column of required) if (!names.has(column)) reject('header',{column});
  return columns;
}

function utc(value:string):string | null {
  // The native dictionary specifies millisecond precision. Never silently truncate a finer timestamp.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z(?![\s\S])/.test(value) || value.startsWith('0000')) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const normalized = date.toISOString();
  return normalized.slice(0,19) === value.slice(0,19) ? normalized : null;
}
function validRunFolder(folder:string, executionId:string):boolean {
  if (!folder.endsWith('-'+executionId)) return false;
  // AWS defines the timestamp's meaning but does not specify its lexical representation.
  return /^[A-Za-z0-9][A-Za-z0-9.+:_-]*(?![\s\S])/.test(folder.slice(0,-executionId.length-1));
}
const billingPartition = /^BILLING_PERIOD=((?!0000)\d{4}-(?:0[1-9]|1[0-2]))(?![\s\S])/;
// The AWS GetExecution examples use UUIDs. Accept that subset for S3 so a hyphenated
// execution ID can never be shortened by treating its leading groups as part of the timestamp.
const s3ExecutionId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
function s3Location(uri:string) {
  if (!uri.startsWith('s3://') || /[\\\p{Cc}\p{Cf}\p{Cs}]/u.test(uri)) return null;
  const segments = uri.slice(5).split('/');
  const bucket = segments.shift();
  if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes('..') ||
    segments.some(s=>s === '' || s === '.' || s === '..')) return null;
  return {bucket,segments};
}
export function parseAwsFocusS3ManifestUri(uri:unknown):AwsFocusS3Selection | null {
  if (typeof uri !== 'string' || uri.length > 5+63+1+1024) return null;
  const location = s3Location(uri);
  if (!location) return null;
  const {bucket,segments} = location;
  const key = segments.join('/');
  // Limit network reads to literal ASCII object keys with unambiguous path segments.
  if (key.length > 1024 || segments.some(s=>/[^A-Za-z0-9._~+=:-]/.test(s))) return null;
  const filename = segments.pop();
  const run = segments.pop();
  const partition = segments.pop();
  const month = billingPartition.exec(partition ?? '');
  if (!month || segments.pop() !== 'metadata') return null;
  const exportName = segments.at(-1);
  if (!exportName || !/^[A-Za-z0-9_-]{1,128}$/.test(exportName) || filename !== exportName+'-Manifest.json') return null;
  if (!run) return null;
  const executionId = run.slice(-36);
  if (!s3ExecutionId.test(executionId) || !validRunFolder(run,executionId)) return null;
  const directory = [...segments,'data',partition,run,''].join('/');
  return {bucket,key,directory,exportName,billingMonth:month[1]!,run};
}
function deliveryFile(uri:unknown, exportName:string, executionId:string) {
  if (typeof uri !== 'string') reject('parts');
  const location = s3Location(uri);
  if (!location) reject('parts');
  const {segments} = location;
  const name = segments.pop()!;
  const chunk = chunkPattern.exec(name);
  if (!chunk || chunk[1] !== exportName) reject('parts');
  let partition = segments.pop();
  if (partition && !partition.startsWith('BILLING_PERIOD=')) {
    if (!validRunFolder(partition,executionId)) reject('parts');
    partition = segments.pop();
  }
  const match = billingPartition.exec(partition ?? '');
  if (!match || segments.pop() !== 'data' || segments.pop() !== exportName) reject('parts');
  return {name,chunk:Number(chunk[2]),billingMonth:match[1]!,directory:uri.slice(0,-name.length)};
}
function readManifest(text:string) {
  bytes(text,awsFocusLimits.manifestBytes);
  let parsed:unknown;
  try { parsed = parseLosslessJson(text.replace(/^\uFEFF/,''),{rejectDuplicateKeys:true}); }
  catch { reject('manifest'); }
  const manifest = record(parsed);
  const {exportArn,executionId} = manifest;
  const arn = typeof exportArn === 'string' && exportArnPattern.exec(exportArn);
  if (!arn || typeof exportArn !== 'string') reject('scope');
  if (typeof executionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?![\s\S])/.test(executionId)) reject('manifest');
  const info = record(manifest.additionalInfo);
  let explicitVersion = false;
  for (const object of [manifest,info]) {
    for (const key of ['FocusVersion','focusVersion']) {
      if (key in object) {
        if (object[key] !== '1.2') reject('version');
        explicitVersion = true;
      }
    }
  }
  const count = info.rowCount;
  if (!(count instanceof JsonNumber) || !/^\d+$/.test(count.source)) reject('manifest');
  const rowCount = Number(count.source);
  if (rowCount > awsFocusLimits.rows) reject('limit');
  const columns = readColumns(manifest.columns,explicitVersion);
  if (!Array.isArray(manifest.dataFiles) || !manifest.dataFiles.length) reject('parts');
  if (manifest.dataFiles.length > awsFocusLimits.parts) reject('limit');
  const files = manifest.dataFiles.map(uri=>deliveryFile(uri,arn[1]!,executionId)).sort((a,b)=>a.chunk-b.chunk);
  const first = files[0]!;
  if (files.some((f,i)=>f.directory !== first.directory || f.chunk !== i+1)) reject('parts');
  return {scope:{exportArn,billingMonth:first.billingMonth},executionId,columns,files,rowCount};
}

export function parseAwsFocusS3Delivery(text:string, selection:AwsFocusS3Selection):
  {state:'ready'; parts:{name:string;key:string}[]} | {state:'invalid'; issues:AwsFocusIssue[]} {
  try {
    const manifest = readManifest(text);
    const directory = 's3://'+selection.bucket+'/'+selection.directory;
    if (manifest.executionId !== selection.run.slice(-36) || manifest.files.some(file=>file.directory !== directory)) {
      reject('parts');
    }
    const parts = manifest.files.map(({name})=>({name,key:selection.directory+name}));
    return {state:'ready',parts};
  } catch (error) {
    if (error instanceof FormatError) return {state:'invalid',issues:[error.issue]};
    throw error;
  }
}

function* records(text:string,file:string) {
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|(?![\s\S]))/y;
  let offset = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  let line = 1;
  while (offset < text.length) {
    const row = line;
    const cells:string[] = [];
    let separator:string;
    do {
      if (cells.length >= awsFocusLimits.columns) reject('limit',{file,row});
      cell.lastIndex = offset;
      const match = cell.exec(text);
      if (!match) reject(row === 1 ? 'header' : 'value',{file,row});
      const quoted = match[1];
      if (quoted === undefined) cells.push(match[2]!);
      else {
        cells.push(quoted.includes('"') ? quoted.replaceAll('""','"') : quoted);
        for (let i = quoted.indexOf('\n'); i >= 0; i = quoted.indexOf('\n',i+1)) line++;
      }
      offset = cell.lastIndex;
      separator = match[3]!;
    } while (separator === ',');
    yield {cells,row};
    line++;
  }
}
const numericValue = /^-?\d+(?:\.\d+)?(?:[eE]([+-]?\d+))?(?![\s\S])/;
function amount(value:string, position:Position) {
  if (value.length > 128) reject('limit',position);
  const parts = numericValue.exec(value);
  if (!parts) reject('value',position);
  if (Math.abs(Number(parts[1] ?? '0')) > 100) reject('limit',position);
  return decimal(value.replace(/^(-?)0+(?=\d)/,'$1'));
}
function monthBounds(billingMonth:string) {
  const start = billingMonth+'-01T00:00:00.000Z';
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth()+1);
  return {start,end:end.toISOString()};
}
function normalizeRow(fields:Record<string,string>, columns:string[], file:string, row:number, bounds:ReturnType<typeof monthBounds>,
  times:Map<string,string>, amounts:Map<string,string>) {
  const position = {file,row};
  if (!account.test(fields.BillingAccountId!)) reject('value',{...position,column:'BillingAccountId'});
  if (fields.SubAccountId && !account.test(fields.SubAccountId)) reject('value',{...position,column:'SubAccountId'});
  if (!currencies.has(fields.BillingCurrency!)) reject('value',{...position,column:'BillingCurrency'});
  if (!categories.has(fields.ChargeCategory!)) reject('value',{...position,column:'ChargeCategory'});
  if (fields.ChargeClass && fields.ChargeClass !== 'Correction') reject('value',{...position,column:'ChargeClass'});
  if (!fields.ServiceName!.trim()) reject('value',{...position,column:'ServiceName'});
  if (fields.BillingAccountType !== undefined && !fields.BillingAccountType.trim()) reject('value',{...position,column:'BillingAccountType'});
  for (const column of timeNames) {
    const raw = fields[column]!;
    let normalized = times.get(raw);
    if (normalized === undefined) {
      normalized = utc(raw) ?? reject('value',{...position,column});
      times.set(raw,normalized);
    }
    fields[column] = normalized;
  }
  if (fields.BillingPeriodStart !== bounds.start) reject('scope',{...position,column:'BillingPeriodStart'});
  if (fields.BillingPeriodEnd !== bounds.end) reject('scope',{...position,column:'BillingPeriodEnd'});
  if (fields.ChargePeriodEnd! <= fields.ChargePeriodStart!) reject('value',{...position,column:'ChargePeriodEnd'});
  let csvSafe = true;
  for (const column of columns) {
    const value = fields[column]!;
    if (numeric.has(column)) {
      if (!value && !costNames.includes(column)) continue;
      let normalized = amounts.get(value);
      if (normalized === undefined) {
        normalized = amount(value,{...position,column});
        amounts.set(value,normalized);
      }
      fields[column] = normalized;
    } else if (csvSafe && formula.test(value)) {
      csvSafe = false;
    }
  }
  const normalized:AwsFocusRow = {
    file,row,billingAccountId:fields.BillingAccountId!,subAccountId:fields.SubAccountId || null,
    invoiceId:fields.InvoiceId?.trim() ? fields.InvoiceId : null,
    invoiceIssuerName:fields.InvoiceIssuerName?.trim() ? fields.InvoiceIssuerName : null,
    currency:fields.BillingCurrency!,service:fields.ServiceName!,resourceId:fields.ResourceId || null,
    billingStart:fields.BillingPeriodStart!.replace('.000Z','Z'),billingEnd:fields.BillingPeriodEnd!.replace('.000Z','Z'),
    chargeStart:fields.ChargePeriodStart!.replace('.000Z','Z'),chargeEnd:fields.ChargePeriodEnd!.replace('.000Z','Z'),
    chargeCategory:fields.ChargeCategory!,chargeClass:fields.ChargeClass || null,billed:fields.BilledCost!,effective:fields.EffectiveCost!,
    contracted:fields.ContractedCost!,list:fields.ListCost!
  };
  return {normalized,csvSafe};
}

function sumCost(rows:AwsFocusRow[], axis:keyof Costs, cache:Map<string,Decimal>):string {
  let scale = 0;
  const amounts = rows.map(row=>{
    const text = row[axis];
    let amount = cache.get(text);
    if (amount === undefined) {
      amount = parseDecimal(text);
      cache.set(text,amount);
    }
    scale = Math.max(scale,amount.scale);
    return amount;
  });
  let sum = 0n;
  for (const amount of amounts) {
    sum += amount.scale === scale ? amount.coefficient : amount.coefficient * 10n ** BigInt(scale-amount.scale);
  }
  return formatDecimal(sum,scale);
}
function billingTotals(rows:AwsFocusRow[]):AwsFocusTotal[] {
  // Every row has already matched this delivery's UTC billing period.
  const groups = new Map<string,AwsFocusRow[]>();
  for (const row of rows) {
    const key = row.billingAccountId+'/'+row.currency;
    const group = groups.get(key);
    if (group) group.push(row);
    else {
      // All totals are returned together on the preview and archive detail pages.
      if (groups.size >= awsFocusLimits.groups) reject('limit',{file:row.file,row:row.row});
      groups.set(key,[row]);
    }
  }
  const amounts = new Map<string,Decimal>();
  return [...groups.keys()].sort().map(key=>{
    const group = groups.get(key)!;
    const {billingAccountId,currency,billingStart,billingEnd} = group[0]!;
    return {billingAccountId,currency,billingStart,billingEnd,lines:group.length,billed:sumCost(group,'billed',amounts),
      effective:sumCost(group,'effective',amounts),contracted:sumCost(group,'contracted',amounts),list:sumCost(group,'list',amounts)};
  });
}
function readSourceManifest(source:AwsFocusSource) {
  if (!source || typeof source.manifest !== 'string' || !Array.isArray(source.parts)) reject('manifest');
  if (source.parts.length > awsFocusLimits.parts) reject('limit');
  return readManifest(source.manifest);
}
function readExport(source:AwsFocusSource, manifest = readSourceManifest(source),
  visitRawRow?:(fields:Readonly<Record<string,string>>,file:string,row:number)=>void):AwsFocusDataset {
  if (source.parts.length !== manifest.files.length) reject('parts');
  const uploads = new Map<string,string>();
  let size = 0;
  for (const part of source.parts) {
    if (!part || !isAwsFocusPartName(part.name) || typeof part.text !== 'string' || uploads.has(part.name)) reject('parts');
    size += bytes(part.text,awsFocusLimits.bytes-size);
    uploads.set(part.name,part.text);
  }
  const rows:AwsFocusRow[] = [];
  const parts:AwsFocusDataset['parts'] = [];
  const bounds = monthBounds(manifest.scope.billingMonth);
  const times = new Map<string,string>();
  const amounts = new Map<string,string>();
  const fields:Record<string,string> = {};
  for (const {name:file} of manifest.files) {
    const text = uploads.get(file);
    if (text === undefined) reject('parts');
    const lines = records(text,file);
    const header = lines.next();
    if (header.done || header.value.cells.length !== manifest.columns.length ||
      header.value.cells.some((value,i)=>value !== manifest.columns[i])) reject('header',{file,row:1});
    let csvSafe = true;
    for (const {cells,row} of lines) {
      if (rows.length >= awsFocusLimits.rows) reject('limit',{file,row});
      if (cells.length !== manifest.columns.length) reject('value',{file,row});
      for (let i = 0; i < cells.length; i++) fields[manifest.columns[i]!] = cells[i]!;
      visitRawRow?.(fields,file,row);
      const result = normalizeRow(fields,manifest.columns,file,row,bounds,times,amounts);
      if (!result.csvSafe) csvSafe = false;
      rows.push(result.normalized);
    }
    parts.push({name:file,csvSafe});
  }
  if (rows.length !== manifest.rowCount) reject('rows');
  return {scope:manifest.scope,executionId:manifest.executionId,dataVersion:'1.2',rows,totals:billingTotals(rows),parts};
}
export function parseAwsFocusExport(source:AwsFocusSource):Result {
  try { return {state:'ready',dataset:readExport(source)}; }
  catch (error) {
    if (error instanceof FormatError) return {state:'invalid',issues:[error.issue]};
    throw error;
  }
}

function csvCell(value:string):string {
  return /[",\t\r\n]/.test(value) ? '"' + value.replaceAll('"','""') + '"' : value;
}
function costUsageRow(fields:Readonly<Record<string,string>>, columns:string[], file:string, row:number):string[] {
  const cells = columns.map(column=>{
    const value = fields[column]!;
    const isNumeric = numeric.has(column);
    if (unsupportedCsvControl.test(value) || (formula.test(value) && !(isNumeric && numericValue.test(value)))) {
      throw new UnsafeCsvError({code:'value',file,row,column});
    }
    // Preserve the mantissa. FOCUS uses uppercase E and omits the sign of a nonnegative exponent.
    return isNumeric ? value.replace(/[eE]-0+(?![\s\S])/,'E0').replace(/[eE]\+?/,'E') : value;
  });
  // AWS supports account display names, so the FOCUS rule for BillingAccountName applies.
  for (const column of ['BillingAccountName','InvoiceIssuerName','ProviderName','PublisherName']) {
    if (!fields[column]!.trim()) reject('value',{file,row,column});
  }
  if (!serviceCategories.has(fields.ServiceCategory!)) reject('value',{file,row,column:'ServiceCategory'});
  const hasQuantity = fields.PricingQuantity !== '';
  const category = fields.ChargeCategory;
  if ((category === 'Tax' && hasQuantity) ||
    ((category === 'Usage' || category === 'Purchase') && fields.ChargeClass !== 'Correction' && !hasQuantity)) {
    reject('value',{file,row,column:'PricingQuantity'});
  }
  const unit = fields.PricingUnit!;
  if (hasQuantity ? !unit.trim() : unit !== '') reject('value',{file,row,column:'PricingUnit'});
  return cells;
}
function costUsageErrorReason(error:FormatError):CostUsageExportInvalid['reason'] {
  if (error instanceof UnsafeCsvError) return 'unsafe_csv';
  switch (error.issue.code) {
    case 'scope': return 'scope';
    case 'header':
    case 'version': return 'columns';
    case 'limit': return 'limit';
    default: return 'value';
  }
}

export function buildAwsFocusCostUsageExport(sources:readonly AwsFocusSource[]):AwsFocusCostUsageExportResult {
  if (!sources.length) return {state:'invalid',reason:'selection'};
  if (sources.length > awsFocusCostUsageExportLimits.batches) return {state:'invalid',reason:'limit'};
  let billingMonth:string | undefined;
  try {
    const deliveries = sources.map(source=>({source,manifest:readSourceManifest(source)}))
      .sort((a,b)=>a.manifest.scope.billingMonth.localeCompare(b.manifest.scope.billingMonth));
    const first = deliveries[0]!.manifest;
    const {exportArn} = first.scope;
    const {columns} = first;
    const selectedMonths = new Set<string>();
    let rowCount = 0;
    for (const {manifest} of deliveries) {
      billingMonth = manifest.scope.billingMonth;
      if (manifest.scope.exportArn !== exportArn) return {state:'invalid',reason:'scope',billingMonth};
      if (selectedMonths.has(billingMonth)) return {state:'invalid',reason:'duplicate_month',billingMonth};
      selectedMonths.add(billingMonth);
      const names = new Set(manifest.columns);
      for (const column of costUsageRequired) if (!names.has(column)) reject('header',{column});
      if (names.size !== columns.length || columns.some(column=>!names.has(column))) {
        return {state:'invalid',reason:'columns',billingMonth};
      }
      rowCount += manifest.rowCount;
      if (rowCount > awsFocusCostUsageExportLimits.rows) return {state:'invalid',reason:'limit',billingMonth};
    }

    const lines:string[] = [];
    let size = 0;
    function append(cells:string[]) {
      const line = cells.map(csvCell).join(',') + '\r\n';
      size += bytes(line,awsFocusCostUsageExportLimits.bytes-size);
      lines.push(line);
    }
    append(columns);
    const months:AwsFocusCostUsageExportMonth[] = [];
    let payer:string | undefined;
    for (const {source,manifest} of deliveries) {
      billingMonth = manifest.scope.billingMonth;
      const dataset = readExport(source,manifest,(fields,file,row)=>append(costUsageRow(fields,columns,file,row)));
      for (const {billingAccountId} of dataset.totals) {
        payer ??= billingAccountId;
        if (billingAccountId !== payer) return {state:'invalid',reason:'scope',billingMonth};
      }
      months.push({billingMonth,executionId:dataset.executionId,rowCount:dataset.rows.length,totals:dataset.totals});
    }
    return {state:'ready',exportArn,csv:lines.join(''),months,rowCount,bytes:size};
  } catch (error) {
    if (error instanceof FormatError) return {
      state:'invalid',reason:costUsageErrorReason(error),...(billingMonth ? {billingMonth} : {}),issue:error.issue
    };
    throw error;
  }
}
