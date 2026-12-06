import { combineDecimals, decimal, JsonNumber, parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';

export const azureFocusLimits = {manifestBytes:16384, bytes:393216, parts:12, rows:1000, columns:128} as const;
export const azureFocusCostUsageExportLimits = {
  archives:3, rows:3 * azureFocusLimits.rows, bytes:3 * azureFocusLimits.bytes
} as const;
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
export interface AzureFocusArchiveMetadata {
  scope:AzureFocusDataset['scope'];
  runId:string;
  deliveredAt:string;
  rowCount:number;
  // Only supplied by the archive loader after verifying the confirmed source and report evidence.
  confirmed?:{billingAccountId:string; parts:readonly {name:string; csvSafe:boolean}[]};
}
type ExportReason = 'selection' | 'scope' | 'duplicate_month' | 'columns' | 'value' | 'unsafe_csv' | 'limit' | 'archive';
type CostUsageExport =
  | {state:'ready'; csv:string; rowCount:number; billingAccountId:string; months:string[]}
  | {state:'invalid'; reason:ExportReason; billingMonth?:string};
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
// A spreadsheet may interpret delimiters even inside a quoted text field.
const formula = /(?:^|[;,\t\r\n])(?:(?![\t\r\n])[\s\p{Cc}\p{Cf}"'])*[=+@\-＝＋＠－]/u;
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
function exportParent(config:Record<string, unknown>) {
  if (typeof config.resourceId !== 'string' || typeof config.exportName !== 'string') reject('scope');
  const match = /^(\/.+)\/providers\/microsoft\.costmanagement\/exports\/([a-z\d][a-z\d._-]*)(?![\s\S])/i.exec(config.resourceId);
  if (!match || match[2]!.toLowerCase() !== config.exportName.toLowerCase()) reject('scope');
  const parent = match[1]!.toLowerCase();
  if (!subscriptionPath.test(parent) && !billingPath.test(parent)) reject('scope');
  return {parent,resourceId:config.resourceId.toLowerCase()};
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
  const {parent:resourceId,resourceId:exportResourceId} = exportParent(config);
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
  return {scope:{resourceId,periodStart:conciseUtc(start),periodEnd:conciseUtc(end)},
    exportResourceId,granularity:config.granularity,
    runId:run.runId,deliveredAt,blobs,rowCount};
}

type CsvMode = 'read' | 'export' | 'confirmed';
function* records(text:string, file:string, mode:CsvMode) {
  let offset = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  let line = 1;
  while (offset < text.length) {
    const row = line;
    const cells:string[] = [];
    const encoded:string[] | undefined = mode === 'read' ? undefined : [];
    const decode = mode !== 'confirmed' || row === 1;
    let separator:number;
    let columns = 0;
    do {
      if (columns++ === azureFocusLimits.columns) reject('limit',{file,row});
      const start = offset;
      let end = start;
      // Resolve escaped pairs before accepting the next closing quote.
      if (text.charCodeAt(start) === 34) {
        let close = text.indexOf('"',start+1);
        let escaped = false;
        while (close >= 0 && text.charCodeAt(close+1) === 34) {
          escaped = true;
          close = text.indexOf('"',close+2);
        }
        if (close < 0) reject(row === 1 ? 'header' : 'value',{file,row});
        end = close+1;
        if (decode) {
          const value = text.slice(start+1,close);
          cells.push(escaped ? value.replaceAll('""','"') : value);
          for (let nl = value.indexOf('\n'); nl >= 0; nl = value.indexOf('\n',nl+1)) line++;
        }
        encoded?.push(text.slice(start,end));
      } else {
        while (end < text.length) {
          const ch = text.charCodeAt(end);
          if (ch === 44 || ch === 10 || ch === 13 || ch === 34) break;
          end++;
        }
        const value = text.slice(start,end);
        if (decode) cells.push(value);
        encoded?.push(value);
      }
      separator = text.charCodeAt(end);
      if (separator === 44) offset = end+1;
      else if (separator === 10 || (separator === 13 && text.charCodeAt(end+1) === 10)) {
        offset = end+(separator === 13 ? 2 : 1);
        line++;
      } else if (end === text.length) offset = end;
      else reject(row === 1 ? 'header' : 'value',{file,row});
    } while (separator === 44);
    yield {row,cells,encoded,nextOffset:offset};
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

function validateAmount(value:string, position:Position, column:string) {
  if (value.length > 128) reject('limit',{...position,column});
  const token = /^-?\d+(?:\.\d+)?(?:[eE]([+-]?\d+))?(?![\s\S])/.exec(value);
  if (!token) reject('value',{...position,column});
  if (token[1] !== undefined && Math.abs(Number(token[1])) > 100) reject('limit',{...position,column});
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
function validateRow(
  fields:Record<string,string>, scope:string, position:Position, parseDate:(value:string | undefined)=>string | null = utc
) {
  for (const key of required) {
    if (key === 'ServiceName' && fields.ServiceName === '' &&
      (fields.ChargeCategory === 'Purchase' || fields.ChargeCategory === 'Adjustment')) continue;
    if (key !== 'ResourceId' && key !== 'ChargeClass' && !fields[key]!.trim()) reject('value',{...position,column:key});
  }
  if (!currencies.has(fields.BillingCurrency!)) reject('value',{...position,column:'BillingCurrency'});
  if (!categories.has(fields.ChargeCategory!)) reject('value',{...position,column:'ChargeCategory'});
  if (fields.ChargeClass && fields.ChargeClass !== 'Correction') reject('value',{...position,column:'ChargeClass'});
  checkRowScope(fields,scope,position);
  const dates = dateColumns.map(column=>{
    const time = parseDate(fields[column]);
    if (!time) reject('value',{...position,column});
    return time;
  });
  if (dates[0]! >= dates[1]!) reject('value',{...position,column:'BillingPeriodEnd'});
  if (dates[2]! >= dates[3]!) reject('value',{...position,column:'ChargePeriodEnd'});
  return dates;
}
function normalizeRow(fields:Record<string,string>, file:string, row:number, scope:string) {
  const position = {file,row};
  const dates = validateRow(fields,scope,position);
  for (const [i,column] of dateColumns.entries()) fields[column] = conciseUtc(dates[i]!);
  let csvSafe = true;
  for (const [column,value] of Object.entries(fields)) {
    if (numeric.has(column) && value !== '') {
      validateAmount(value,position,column);
      fields[column] = decimal(value.replace(/^(-?)0+(?=\d)/,'$1'));
    } else if (csvSafe && formula.test(value)) csvSafe = false;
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

function sourceManifest(source:AzureFocusSource) {
  if (!source || typeof source.manifest !== 'string' || !Array.isArray(source.parts)) reject('manifest');
  if (source.parts.length > azureFocusLimits.parts) reject('limit');
  const manifest = readManifest(source.manifest);
  if (source.parts.length !== manifest.blobs.length) reject('parts');
  return manifest;
}
type Manifest = ReturnType<typeof sourceManifest>;
function sourceParts(source:AzureFocusSource) {
  const uploads = new Map<string,{text:string; bytes:number}>();
  let size = 0;
  for (const part of source.parts) {
    if (!part || !isAzureFocusPartName(part.name) || typeof part.text !== 'string' || uploads.has(part.name)) reject('parts');
    const length = bytes(part.text,azureFocusLimits.bytes-size);
    size += length;
    uploads.set(part.name,{text:part.text,bytes:length});
  }
  return uploads;
}

function* readParts(source:AzureFocusSource, manifest:Manifest, mode:CsvMode = 'read') {
  const uploads = sourceParts(source);
  const subscription = subscriptionPath.test(manifest.scope.resourceId);
  for (const blob of manifest.blobs) {
    const file = blob.name;
    const upload = uploads.get(file);
    if (!upload) reject('parts');
    if (upload.bytes !== blob.bytes) reject('bytes',{file});
    const lines = records(upload.text,file,mode);
    const header = lines.next();
    if (header.done) reject('header',{file,row:1});
    const headers = header.value.cells;
    const sorted = validateHeaders(headers,file,subscription);
    yield {file,headers,sorted,lines,expectedRows:blob.rows,encodedHeader:header.value.encoded,
      body:mode === 'confirmed' ? upload.text.slice(header.value.nextOffset) : ''};
  }
}

function readExport(source:AzureFocusSource):AzureFocusDataset {
  const manifest = sourceManifest(source);
  let schema:string[] | undefined;
  const rows:AzureFocusRow[] = [];
  const parts:AzureFocusDataset['parts'] = [];
  const semanticRows:string[] = [];
  for (const {file,headers,sorted,lines,expectedRows} of readParts(source,manifest)) {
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
    if (count !== expectedRows) reject('rows',{file});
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

function fullExportMonth(manifest:Manifest, month:string) {
  const {periodStart,periodEnd} = manifest.scope;
  const first = month+'-01T00:00:00Z';
  if (periodStart !== first) return false;
  const next = new Date(first);
  const last = new Date(next);
  last.setUTCMonth(last.getUTCMonth()+1,0);
  next.setUTCMonth(next.getUTCMonth()+1,6);
  // The Azure manifest uses the last included date. Azure's prior-month reruns continue through day 5.
  return periodEnd === last.toISOString().replace('.000Z','Z') &&
    next.getUTCFullYear() <= 9999 && manifest.deliveredAt >= next.toISOString().replace('.000Z','.0000000Z');
}

function matchesArchive(manifest:Manifest, expected:AzureFocusArchiveMetadata) {
  const {scope,runId,deliveredAt,rowCount} = expected;
  return manifest.scope.resourceId === scope.resourceId && manifest.scope.periodStart === scope.periodStart &&
    manifest.scope.periodEnd === scope.periodEnd && manifest.runId === runId &&
    manifest.deliveredAt === deliveredAt && manifest.rowCount === rowCount;
}

const validationHeaders = [...required,'SubAccountId','x_BillingAccountId','x_BillingProfileId'];

const exportReason:Record<AzureFocusIssue['code'],ExportReason> = {
  manifest:'archive',version:'archive',scope:'scope',parts:'archive',bytes:'archive',rows:'archive',
  header:'columns',value:'value',limit:'limit'
};

export function buildAzureFocusCostUsageExport(
  sources:readonly AzureFocusSource[],
  expected?:readonly AzureFocusArchiveMetadata[]
):CostUsageExport {
  if (sources.length < 1 || sources.length > azureFocusCostUsageExportLimits.archives) {
    return {state:'invalid',reason:'selection'};
  }
  if (expected && expected.length !== sources.length) return {state:'invalid',reason:'archive'};
  let billingMonth:string | undefined;
  const invalid = (reason:ExportReason):CostUsageExport =>
    billingMonth === undefined ? {state:'invalid',reason} : {state:'invalid',reason,billingMonth};
  try {
    const archives = sources.map((source,i)=>{
      const manifest = sourceManifest(source);
      return {source,manifest,month:manifest.scope.periodStart.slice(0,7),expected:expected?.[i]};
    }).sort((a,b)=>a.month < b.month ? -1 : a.month > b.month ? 1 : 0);

    const baseline = archives[0]!.manifest;
    const months = new Set<string>();
    const runs = new Set<string>();
    for (const {manifest,month,expected:archive} of archives) {
      billingMonth = month;
      if (archive && !matchesArchive(manifest,archive)) return invalid('archive');
      if ((manifest.granularity !== 'Daily' && manifest.granularity !== 'Monthly') || !fullExportMonth(manifest,month)) {
        return invalid('selection');
      }
      if (months.has(month)) return invalid('duplicate_month');
      const run = manifest.runId.toLowerCase();
      if (runs.has(run)) return invalid('selection');
      if (manifest.granularity !== baseline.granularity ||
        manifest.exportResourceId !== baseline.exportResourceId) return invalid('scope');
      months.add(month);
      runs.add(run);
    }

    let billingAccountId = '';
    let billingAccountKey = '';
    function selectAccount(account:string) {
      const key = account.toLowerCase();
      if (billingAccountId) return key === billingAccountKey;
      billingAccountId = account;
      billingAccountKey = key;
      return true;
    }
    let rowCount = 0;
    let schema:string[] | undefined;
    let outputColumns:string[] | undefined;
    const output:string[] = [];
    for (const {source,manifest,month,expected:archive} of archives) {
      billingMonth = month;
      const confirmed = archive?.confirmed;
      const safety = confirmed && new Map(confirmed.parts.map(part=>[part.name,part.csvSafe]));
      if (confirmed && (safety!.size !== manifest.blobs.length || confirmed.parts.length !== manifest.blobs.length ||
        Boolean(confirmed.billingAccountId) !== (manifest.rowCount > 0))) return invalid('archive');
      if (confirmed?.billingAccountId && !selectAccount(confirmed.billingAccountId)) return invalid('scope');
      let archiveRows = 0;
      const dates = new Map<string,string>();
      function parseDate(value:string | undefined) {
        if (value === undefined) return null;
        const previous = dates.get(value);
        if (previous !== undefined) return previous;
        const parsed = utc(value);
        if (parsed && dates.size < 128) dates.set(value,parsed);
        return parsed;
      }
      const mode = confirmed ? 'confirmed' : 'export';
      for (const {file,headers,sorted,lines,expectedRows,encodedHeader,body} of readParts(source,manifest,mode)) {
        if (safety) {
          const safe = safety.get(file);
          if (typeof safe !== 'boolean') return invalid('archive');
          if (!safe) return invalid('unsafe_csv');
        }
        if (!schema) {
          schema = sorted;
          outputColumns = headers;
          output.push(encodedHeader!.join(',')+'\n');
        } else if (schema.length !== sorted.length || schema.some((name,i)=>name !== sorted[i])) return invalid('columns');
        const order = outputColumns!.map(name=>headers.indexOf(name));
        if (confirmed && order.every((index,i)=>index === i)) {
          // The identical verified CSV needs no row decoding when its columns already align.
          if ((body.length === 0) !== (expectedRows === 0)) return invalid('archive');
          if (body) output.push(body.endsWith('\n') ? body : body+'\n');
          archiveRows += expectedRows;
          rowCount += expectedRows;
          continue;
        }
        const numericColumns = headers.map(name=>numeric.has(name));
        const bindings = validationHeaders.map(name=>({name,index:headers.indexOf(name)})).filter(({index})=>index >= 0);
        const fields:Record<string,string> = Object.create(null);
        const projected:string[] = [];
        let partRows = 0;
        for (const {row,cells,encoded} of lines) {
          rowCount++;
          archiveRows++;
          if (rowCount > azureFocusCostUsageExportLimits.rows || archiveRows > azureFocusLimits.rows) return invalid('limit');
          if (encoded!.length !== headers.length) return invalid('value');
          const position = {file,row};
          if (!confirmed) {
            for (const {name,index} of bindings) fields[name] = cells[index]!;
            validateRow(fields,manifest.scope.resourceId,position,parseDate);
            if (!selectAccount(fields.BillingAccountId!)) return invalid('scope');
            for (let i=0;i<cells.length;i++) {
              const value = cells[i]!;
              if (!value) continue;
              if (numericColumns[i]) validateAmount(value,position,headers[i]!);
              else if (formula.test(value)) return invalid('unsafe_csv');
            }
          }

          for (let i=0;i<order.length;i++) projected[i] = encoded![order[i]!]!;
          output.push(projected.join(',')+'\n');
          partRows++;
        }
        if (partRows !== expectedRows) return invalid('archive');
      }
      if (archiveRows !== manifest.rowCount) return invalid('archive');
    }

    if (rowCount > azureFocusCostUsageExportLimits.rows) return invalid('limit');
    if (!billingAccountId) return invalid('scope');
    const csv = output.join('');
    if (encoder.encode(csv).length > azureFocusCostUsageExportLimits.bytes) return invalid('limit');
    return {state:'ready',csv,rowCount,billingAccountId,months:[...months]};
  } catch (error) {
    if (error instanceof FormatError) return invalid(exportReason[error.issue.code]);
    throw error;
  }
}
