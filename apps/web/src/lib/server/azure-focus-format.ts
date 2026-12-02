import { combineDecimals, decimal, JsonNumber, parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';

export const azureFocusLimits = {manifestBytes:16384, bytes:393216, parts:12, rows:1000, columns:128} as const;
export interface AzureFocusSource {manifest: string; parts: {name:string; text:string}[]}
export interface AzureFocusIssue {
  code: 'manifest' | 'version' | 'scope' | 'parts' | 'bytes' | 'rows' | 'header' | 'value' | 'limit';
  file?: string;
  row?: number;
  column?: string;
}
interface Costs {billed:string; effective:string; contracted:string; list:string}
export interface AzureFocusRow extends Costs {
  file:string; row:number; currency:string; service:string | null; resourceId:string | null;
  chargeStart:string; chargeEnd:string; billingAccountId:string; billingStart:string; billingEnd:string;
  chargeCategory:string; chargeClass:'Correction' | null;
}
export interface AzureFocusTotal extends Costs {currency:string; billingStart:string; billingEnd:string}
export interface AzureFocusDataset {
  scope:{resourceId:string; periodStart:string; periodEnd:string};
  runId:string; deliveredAt:string; dataVersion:'1.0r2';
  rows:AzureFocusRow[]; totals:AzureFocusTotal[]; parts:{name:string; csvSafe:boolean}[]; semanticKey:string;
}
type Result = {state:'ready'; dataset:AzureFocusDataset} | {state:'invalid'; issues:AzureFocusIssue[]};

const required = [
  'BilledCost','EffectiveCost','ContractedCost','ListCost','BillingCurrency','BillingAccountId',
  'BillingPeriodStart','BillingPeriodEnd','ChargePeriodStart','ChargePeriodEnd','ChargeCategory',
  'ChargeClass','ServiceName','ResourceId'
];
const standard = new Set([...required, 'AvailabilityZone','BillingAccountName','BillingAccountType',
  'ChargeDescription','ChargeFrequency','CommitmentDiscountCategory','CommitmentDiscountId',
  'CommitmentDiscountName','CommitmentDiscountStatus','CommitmentDiscountType','ConsumedQuantity',
  'ConsumedUnit','ContractedUnitPrice','InvoiceIssuerName','ListUnitPrice','PricingCategory','PricingQuantity',
  'PricingUnit','ProviderName','PublisherName','RegionId','RegionName','ResourceName','ResourceType',
  'ServiceCategory','SkuId','SkuPriceId','SubAccountId','SubAccountName','SubAccountType','Tags']);
const numeric = new Set(['BilledCost','EffectiveCost','ContractedCost','ListCost','ConsumedQuantity',
  'ContractedUnitPrice','ListUnitPrice','PricingQuantity','x_BilledCostInUsd','x_BilledUnitPrice',
  'x_BillingExchangeRate','x_ContractedCostInUsd','x_EffectiveCostInUsd','x_EffectiveUnitPrice',
  'x_ListCostInUsd','x_PartnerCreditRate','x_PricingBlockSize']);
const dateColumns = ['BillingPeriodStart','BillingPeriodEnd','ChargePeriodStart','ChargePeriodEnd'] as const;
const currencies = new Set(Intl.supportedValuesOf('currency'));
const categories = new Set(['Usage','Purchase','Tax','Credit','Adjustment']);
const formula = /^[\s\p{Cc}\p{Cf}"']*[=+@\-＝＋＠－]/u;
const extensionColumn = /^x_[A-Za-z0-9_]+(?![\s\S])/;
const encoder = new TextEncoder();
type Position = Omit<AzureFocusIssue,'code'>;
class FormatError extends Error {
  readonly issue:AzureFocusIssue;
  constructor(issue:AzureFocusIssue) { super(issue.code); this.issue = issue; }
}
function reject(code:AzureFocusIssue['code'], position:Position = {}):never {
  throw new FormatError({code,...position});
}
function record(value:unknown):Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof JsonNumber) reject('manifest');
  return value as Record<string, unknown>;
}
function count(value:unknown):number {
  if (!(value instanceof JsonNumber) || !/^\d+$/.test(value.source)) reject('manifest');
  const n = Number(value.source);
  if (!Number.isSafeInteger(n)) reject('limit');
  return n;
}
function bytes(text:string, budget:number):number {
  if (text.length > budget) reject('limit');
  if (/\p{Cs}/u.test(text)) reject('bytes');
  const length = encoder.encode(text).length;
  if (length > budget) reject('limit');
  return length;
}
export function isAzureFocusPartName(name:unknown):name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.csv(?![\s\S])/i.test(name);
}
function basename(blob:unknown):string {
  if (typeof blob !== 'string' || /[\\:%?#\p{Cc}\p{Cf}]/u.test(blob)) reject('parts');
  const segments = blob.split('/');
  if (segments.some(s => s === '' || s === '.' || s === '..')) reject('parts');
  const name = segments.at(-1);
  if (!isAzureFocusPartName(name)) reject('parts');
  return name;
}

// Use a fixed width internally for chronological comparisons. Date.toISOString() alone loses 100 ns ticks.
function utc(value:unknown, allowUnzoned = false):string | null {
  if (typeof value !== 'string') return null;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?(Z?)(?![\s\S])/.exec(value);
  if (!parts || (!allowUnzoned && !parts[3]) || value.startsWith('0000')) return null;
  const seconds = parts[1]!;
  const time = Date.parse(seconds + 'Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0,19) !== seconds) return null;
  return seconds + '.' + (parts[2] ?? '').padEnd(7,'0') + 'Z';
}
function conciseUtc(time:string):string {
  return time.replace(/(\.\d*?)0+Z$/, '$1Z').replace('.Z','Z');
}

const subscriptionPath = /^\/subscriptions\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})(?![\s\S])/i;
const billingPath = /^\/providers\/microsoft\.billing\/billingaccounts\/([a-z\d][a-z\d.:_-]*)(?:\/billingprofiles\/([a-z\d][a-z\d._-]*))?(?![\s\S])/i;
function exportParent(config:Record<string, unknown>):string {
  if (typeof config.resourceId !== 'string' || typeof config.exportName !== 'string') reject('scope');
  const match = /^(\/.+)\/providers\/microsoft\.costmanagement\/exports\/([a-z\d][a-z\d._-]*)(?![\s\S])/i.exec(config.resourceId);
  if (!match || match[2]!.toLowerCase() !== config.exportName.toLowerCase()) reject('scope');
  const parent = match[1]!.toLowerCase();
  if (!subscriptionPath.test(parent) && !billingPath.test(parent)) reject('scope');
  return parent;
}
function readManifest(text:string) {
  bytes(text,azureFocusLimits.manifestBytes);
  let parsed:unknown;
  try { parsed = parseLosslessJson(text.replace(/^\uFEFF/,''),{rejectDuplicateKeys:true}); }
  catch { reject('manifest'); }
  const m = record(parsed);
  const config = record(m.exportConfig);
  const delivery = record(m.deliveryConfig);
  const run = record(m.runInfo);
  if (m.manifestVersion !== '2024-04-01' || config.type !== 'FocusCost' || config.dataVersion !== '1.0r2' ||
    delivery.fileFormat !== 'Csv' || delivery.compressionMode !== 'None') reject('version');
  const resourceId = exportParent(config);
  const start = utc(run.startDate,true);
  const end = utc(run.endDate,true);
  const deliveredAt = utc(run.submittedTime);
  if (!start || !end || end < start || !deliveredAt || typeof run.runId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?![\s\S])/.test(run.runId)) reject('manifest');

  const blobCount = count(m.blobCount);
  const byteCount = count(m.byteCount);
  const rowCount = count(m.dataRowCount);
  if (blobCount > azureFocusLimits.parts || byteCount > azureFocusLimits.bytes || rowCount > azureFocusLimits.rows) reject('limit');
  if (!Array.isArray(m.blobs) || !blobCount || m.blobs.length !== blobCount) reject('parts');
  const blobs = m.blobs.map((entry:unknown) => {
    const blob = record(entry);
    return {name:basename(blob.blobName), bytes:count(blob.byteCount), rows:count(blob.dataRowCount)};
  });
  if (new Set(blobs.map(b=>b.name)).size !== blobs.length) reject('parts');
  if (blobs.reduce((sum,b) => sum+b.bytes,0) !== byteCount) reject('bytes');
  if (blobs.reduce((sum,b) => sum+b.rows,0) !== rowCount) reject('rows');
  return {scope:{resourceId,periodStart:conciseUtc(start),periodEnd:conciseUtc(end)},runId:run.runId,deliveredAt,blobs};
}

function* records(text:string, file:string) {
  // Match a whole cell and separator so malformed quotes or a bare CR cannot be skipped.
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|(?![\s\S]))/y;
  let offset = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  let line = 1;
  while (offset < text.length) {
    const row = line;
    const cells:string[] = [];
    let delimiter:string;
    do {
      if (cells.length === azureFocusLimits.columns) reject('limit',{file,row});
      cell.lastIndex = offset;
      const match = cell.exec(text);
      if (!match) reject(row === 1 ? 'header' : 'value',{file,row});
      cells.push(match[1] === undefined ? match[2]! : match[1].replaceAll('""','"'));
      line += match[0].split('\n').length - 1;
      offset = cell.lastIndex;
      delimiter = match[3]!;
    } while (delimiter === ',');
    yield {row,cells};
  }
}

function validateHeaders(cells:string[], file:string, subscription:boolean):string[] {
  const position = {file,row:1};
  const names = new Set(cells);
  if (names.size !== cells.length || cells.some(c=>!standard.has(c) && !extensionColumn.test(c))) reject('header',position);
  const missing = required.find(name=>!names.has(name));
  if (missing) reject('header',{...position,column:missing});
  if (subscription && !names.has('SubAccountId')) reject('header',{...position,column:'SubAccountId'});
  return [...cells].sort();
}

function amount(value:string, position:Position):string {
  if (value.length > 128) reject('limit',position);
  const token = /^(-?)(\d+)(\.\d+)?(?:[eE]([+-]?\d+))?(?![\s\S])/.exec(value);
  if (!token) reject('value',position);
  if (Math.abs(Number(token[4] ?? '0')) > 100) reject('limit',position);
  return decimal(value.replace(/^(-?)0+(?=\d)/,'$1'));
}

function checkRowScope(fields:Record<string,string>, resourceId:string, position:Position) {
  // In EA, FOCUS BillingAccountId names the account. In MCA it names the invoiced profile.
  const billingId = fields.BillingAccountId!.toLowerCase();
  const billing = billingPath.exec(billingId);
  if (!billing) reject('scope',{...position,column:'BillingAccountId'});
  const account = billing[1]!;
  const accountPath = '/providers/microsoft.billing/billingaccounts/' + account;
  const subscription = subscriptionPath.exec(resourceId);
  if (subscription) {
    const sub = fields.SubAccountId!.toLowerCase();
    if (sub !== resourceId && sub !== subscription[1]) reject('scope',{...position,column:'SubAccountId'});
  } else if (resourceId !== accountPath && resourceId !== billingId) {
    reject('scope',{...position,column:'BillingAccountId'});
  }
  const rowAccount = fields.x_BillingAccountId?.toLowerCase();
  if (rowAccount && rowAccount !== account && rowAccount !== accountPath) reject('scope',{...position,column:'x_BillingAccountId'});
  const rowProfile = fields.x_BillingProfileId?.toLowerCase();
  if (rowProfile && rowProfile !== (billing[2] ?? account) && rowProfile !== billingId) {
    reject('scope',{...position,column:'x_BillingProfileId'});
  }
}
function normalizeRow(fields:Record<string,string>, file:string, row:number, scope:string) {
  const position = {file,row};
  for (const key of required) {
    if (key === 'ServiceName' && fields.ServiceName === '' &&
      (fields.ChargeCategory === 'Purchase' || fields.ChargeCategory === 'Adjustment')) continue;
    if (key !== 'ResourceId' && key !== 'ChargeClass' && !fields[key]!.trim()) reject('value',{...position,column:key});
  }
  if (!currencies.has(fields.BillingCurrency!)) reject('value',{...position,column:'BillingCurrency'});
  if (!categories.has(fields.ChargeCategory!)) reject('value',{...position,column:'ChargeCategory'});
  if (fields.ChargeClass && fields.ChargeClass !== 'Correction') reject('value',{...position,column:'ChargeClass'});
  checkRowScope(fields,scope,position);
  for (const column of dateColumns) {
    const time = utc(fields[column]);
    if (!time) reject('value',{...position,column});
    fields[column] = time;
  }
  if (fields.BillingPeriodStart! >= fields.BillingPeriodEnd!) reject('value',{...position,column:'BillingPeriodEnd'});
  if (fields.ChargePeriodStart! >= fields.ChargePeriodEnd!) reject('value',{...position,column:'ChargePeriodEnd'});
  for (const column of dateColumns) fields[column] = conciseUtc(fields[column]!);
  let csvSafe = true;
  for (const [column,value] of Object.entries(fields)) {
    if (numeric.has(column) && value !== '') fields[column] = amount(value,{...position,column});
    // Spreadsheet delimiter/quoting choices vary when opening original CSV bytes.
    else if (csvSafe && value.split(/[;,\t\r\n]/).some(segment => formula.test(segment))) csvSafe = false;
  }
  const normalized:AzureFocusRow = {file,row,currency:fields.BillingCurrency!,service:fields.ServiceName || null,
    resourceId:fields.ResourceId || null,chargeStart:fields.ChargePeriodStart!,chargeEnd:fields.ChargePeriodEnd!,
    billingAccountId:fields.BillingAccountId!,billingStart:fields.BillingPeriodStart!,billingEnd:fields.BillingPeriodEnd!,
    chargeCategory:fields.ChargeCategory!,chargeClass:fields.ChargeClass === 'Correction' ? 'Correction' : null,
    billed:fields.BilledCost!,effective:fields.EffectiveCost!,contracted:fields.ContractedCost!,list:fields.ListCost!};
  return {normalized,csvSafe};
}
function billingTotals(rows:AzureFocusRow[]) {
  const totals = new Map<string,AzureFocusTotal>();
  for (const row of rows) {
    const {billingStart,billingEnd,currency} = row;
    const key = JSON.stringify([billingStart,billingEnd,currency]);
    const total = totals.get(key) ?? {billingStart,billingEnd,currency,billed:'0',effective:'0',contracted:'0',list:'0'};
    for (const axis of ['billed','effective','contracted','list'] as const) {
      const sum = combineDecimals(total[axis],row[axis],'add');
      total[axis] = sum.includes('.') ? sum.replace(/0+$/,'').replace(/\.$/,'') : sum;
    }
    totals.set(key,total);
    if (totals.size > 64) reject('limit',{file:row.file,row:row.row});
  }
  return [...totals.keys()].sort().map(key=>totals.get(key)!);
}

function readExport(source:AzureFocusSource):AzureFocusDataset {
  if (!source || typeof source.manifest !== 'string' || !Array.isArray(source.parts)) reject('manifest');
  if (source.parts.length > azureFocusLimits.parts) reject('limit');
  const manifest = readManifest(source.manifest);
  if (source.parts.length !== manifest.blobs.length) reject('parts');
  const uploads = new Map<string,{text:string; bytes:number}>();
  let size = 0;
  for (const part of source.parts) {
    if (!part || !isAzureFocusPartName(part.name) || typeof part.text !== 'string' || uploads.has(part.name)) reject('parts');
    const length = bytes(part.text,azureFocusLimits.bytes-size);
    size += length;
    uploads.set(part.name,{text:part.text,bytes:length});
  }
  let schema:string[] | undefined;
  const rows:AzureFocusRow[] = [];
  const parts:AzureFocusDataset['parts'] = [];
  const semanticRows:string[] = [];
  for (const blob of manifest.blobs) {
    const file = blob.name;
    const upload = uploads.get(file);
    if (!upload) reject('parts');
    if (upload.bytes !== blob.bytes) reject('bytes',{file});
    const lines = records(upload.text,file);
    const header = lines.next();
    if (header.done) reject('header',{file,row:1});
    const headers = header.value.cells;
    const sorted = validateHeaders(headers,file,subscriptionPath.test(manifest.scope.resourceId));
    if (schema && (schema.length !== sorted.length || schema.some((name,i) => name !== sorted[i]))) reject('header',{file,row:1});
    schema = sorted;
    let csvSafe = true;
    let count = 0;
    for (const {row,cells} of lines) {
      if (rows.length >= azureFocusLimits.rows) reject('limit',{file,row});
      if (cells.length !== headers.length) reject('value',{file,row});
      const fields = Object.fromEntries(headers.map((name,i)=>[name,cells[i]!]));
      const result = normalizeRow(fields,file,row,manifest.scope.resourceId);
      if (!result.csvSafe) csvSafe = false;
      rows.push(result.normalized);
      semanticRows.push(JSON.stringify(sorted.map(name=>fields[name])));
      count++;
    }
    if (count !== blob.rows) reject('rows',{file});
    parts.push({name:file,csvSafe});
  }
  return {scope:manifest.scope,runId:manifest.runId,deliveredAt:manifest.deliveredAt,dataVersion:'1.0r2',
    rows,totals:billingTotals(rows),parts,semanticKey:JSON.stringify([schema,semanticRows.sort()])};
}
export function parseAzureFocusExport(source:AzureFocusSource):Result {
  try { return {state:'ready',dataset:readExport(source)}; }
  catch (error) {
    if (error instanceof FormatError) return {state:'invalid',issues:[error.issue]};
    throw error;
  }
}
