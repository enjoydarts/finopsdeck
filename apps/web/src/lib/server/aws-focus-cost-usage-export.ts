import {z} from 'zod';
import {digestToken} from '../../../../../packages/core/src/security.ts';
import {
  awsFocusCostUsageExportLimits,buildAwsFocusCostUsageExport,isAwsFocusPartName,
  type AwsFocusSource
} from './aws-focus-format.ts';
import {decodeAwsFocusUpload,type AwsFocusUpload} from './aws-focus-upload.ts';

const pageSize = 20;
// Includes the manifest, encoded compressed files, part names, and stored safety flags.
const archiveByteLimit = 430_000;
const uuid = z.uuid();

export const awsCostUsageExportErrors = {
  selection:'awsNativeExport.errorSelection',scope:'awsNativeExport.errorScope',duplicate_month:'awsNativeExport.errorDuplicateMonth',
  columns:'awsNativeExport.errorColumns',value:'awsNativeExport.errorValue',unsafe_csv:'awsNativeExport.errorUnsafeCsv',
  limit:'awsNativeExport.errorLimit',unavailable:'awsNativeExport.errorUnavailable',archive:'awsNativeExport.errorArchive'
} as const;

type ExportReason = keyof typeof awsCostUsageExportErrors;
type SelectionProblem = {state:'invalid';reason:ExportReason;billingMonth?:string};

export function readAwsCostUsageExportId(value:unknown) {
  const result = uuid.safeParse(value);
  return result.success ? result.data.toLowerCase() : null;
}

export function readAwsCostUsageExportIds(values:readonly unknown[]) {
  if (!values.length || values.length > awsFocusCostUsageExportLimits.batches) return null;
  const ids = new Set<string>();
  for (const value of values) {
    const id = readAwsCostUsageExportId(value);
    if (id === null || ids.has(id)) return null;
    ids.add(id);
  }
  return [...ids];
}

export function awsCostUsageExportErrorStatus(reason:ExportReason) {
  if (reason === 'selection') return 400;
  if (reason === 'limit') return 413;
  if (reason === 'value' || reason === 'archive') return 422;
  return 409;
}

interface Candidate {
  id:string;
  exportArn:string;
  billingMonth:string;
  executionId:string;
  createdAt:string;
  rowCount:number;
}

export async function listAwsFocusCostUsageCandidates(db:D1Database,
  selection:{anchor?:string|null;from?:string;to?:string;before?:string|null}) {
  const {anchor = null,from = '',to = '',before = null} = selection;
  const boundaryColumns = `id,export_arn AS exportArn,billing_month AS billingMonth,execution_id AS executionId,
    created_at AS createdAt,row_count AS rowCount`;
  const [scope,boundary] = await Promise.all([
    anchor ? db.prepare(`SELECT ${boundaryColumns} FROM aws_focus_batches WHERE id=? AND undone_at IS NULL`)
      .bind(anchor).first<Candidate>() : null,
    before ? db.prepare(`SELECT ${boundaryColumns} FROM aws_focus_batches WHERE id=?`)
      .bind(before).first<Candidate>() : null
  ]);
  if (anchor && !scope) return {anchor:null,anchorArn:null,anchorCandidate:null,previous:null,next:null,candidates:[] as Candidate[]};

  const firstMonth = from || '0001-01';
  const lastMonth = to || '9999-12';
  const cursor = boundary && (!scope || boundary.exportArn === scope.exportArn) &&
    boundary.billingMonth >= firstMonth && boundary.billingMonth <= lastMonth ? boundary : null;
  const matchesScope = `b.undone_at IS NULL ${scope ? 'AND b.export_arn=?3' : ''}`;
  const tuple = '(b.billing_month,b.created_at,b.id)';
  const cursorTuple = '(?4,?5,?6)';
  // At a cursor, the tuple supplies one end of the month range and lets SQLite seek to the exact key.
  const nextRange = cursor ? `b.billing_month>=?1 AND ${tuple}<${cursorTuple}` : 'b.billing_month BETWEEN ?1 AND ?2';
  const result = await db.prepare(`
    SELECT ${cursor ? `COALESCE((
        SELECT b.id FROM aws_focus_batches b WHERE ${matchesScope} AND b.billing_month<=?2 AND ${tuple}>=${cursorTuple}
        ORDER BY b.billing_month,b.created_at,b.id LIMIT 1 OFFSET ?7
      ),'')` : 'NULL'} AS previous,
      (SELECT json_group_array(json_object('id',id,'exportArn',export_arn,'billingMonth',billing_month,'executionId',execution_id,
          'createdAt',created_at,'rowCount',row_count) ORDER BY billing_month DESC,created_at DESC,id DESC) FROM (
        SELECT b.id,b.export_arn,b.billing_month,b.execution_id,b.created_at,b.row_count FROM aws_focus_batches b
        WHERE ${matchesScope} AND ${nextRange}
        ORDER BY b.billing_month DESC,b.created_at DESC,b.id DESC LIMIT ?8
      )) AS candidates
  `).bind(firstMonth,lastMonth,scope?.exportArn ?? null,cursor?.billingMonth ?? null,cursor?.createdAt ?? null,
    cursor?.id ?? null,pageSize,pageSize+1).first<{previous:string|null;candidates:string}>();
  const items:Candidate[] = result ? JSON.parse(result.candidates) : [];
  const candidates = items.slice(0,pageSize);
  const anchorCandidate:Candidate|null = scope && {
    id:scope.id,exportArn:scope.exportArn,billingMonth:scope.billingMonth,executionId:scope.executionId,
    createdAt:scope.createdAt,rowCount:scope.rowCount
  };
  return {anchor:scope?.id ?? null,anchorArn:scope?.exportArn ?? null,anchorCandidate,previous:result?.previous ?? null,candidates,
    next:items.length > pageSize ? candidates.at(-1)!.id : null};
}

interface Archive {
  id:string;
  exportArn:string;
  billingMonth:string;
  executionId:string;
  rowCount:number;
  sourceHash:string;
  manifest:string|null;
  parts:string|null;
}

async function readProvenArchive(archive:Archive) {
  if (archive.manifest === null || archive.parts === null) return {state:'limit'} as const;
  const stored:unknown = JSON.parse(archive.parts);
  if (!Array.isArray(stored) || !stored.length) return {state:'archive'} as const;
  const parts:AwsFocusUpload['parts'] = [];
  for (const part of stored) {
    if (!part || !isAwsFocusPartName(part.name) || typeof part.gzip !== 'string') return {state:'archive'} as const;
    parts.push({name:part.name,gzip:part.gzip});
  }
  const upload = {manifest:archive.manifest,parts};
  // Original part order and bytes were sealed at confirmation. Stored JSON includes an extra safety flag per part.
  if (await digestToken(JSON.stringify(upload)) !== archive.sourceHash) return {state:'archive'} as const;
  const decoded = await decodeAwsFocusUpload(upload);
  if (decoded.state !== 'ready') return {state:decoded.state === 'badFile' ? 'archive' : 'limit'} as const;
  return decoded;
}

export async function loadAwsFocusCostUsageArchive(db:D1Database,input:readonly unknown[],anchorArn?:string|null) {
  const invalid = (reason:ExportReason,billingMonth?:string):SelectionProblem => billingMonth === undefined
    ? {state:'invalid',reason} : {state:'invalid',reason,billingMonth};
  if (input.length > awsFocusCostUsageExportLimits.batches) return invalid('limit');
  const ids = readAwsCostUsageExportIds(input);
  if (!ids) return invalid('selection');

  // Read the selected active archives in one database snapshot. Each row is bounded before crossing the D1 binding.
  const {results:archives} = await db.prepare(`
    WITH selected AS MATERIALIZED (
      SELECT b.id,length(CAST(b.source_manifest AS BLOB))+length(CAST(b.source_parts AS BLOB)) <= ?2 AS withinBudget
      FROM json_each(?1) requested CROSS JOIN aws_focus_batches b ON b.id=requested.value
      WHERE b.undone_at IS NULL
    )
    SELECT b.id,b.export_arn AS exportArn,b.billing_month AS billingMonth,b.execution_id AS executionId,
      b.row_count AS rowCount,b.source_hash AS sourceHash,
      CASE WHEN s.withinBudget THEN b.source_manifest END AS manifest,
      CASE WHEN s.withinBudget THEN b.source_parts END AS parts
    FROM selected s CROSS JOIN aws_focus_batches b ON b.id=s.id ORDER BY b.billing_month,b.id
  `).bind(JSON.stringify(ids),archiveByteLimit).all<Archive>();
  if (archives.length !== ids.length) return invalid('unavailable');
  const exportArn = archives[0]!.exportArn;
  if ((anchorArn && exportArn !== anchorArn) || archives.some(archive=>archive.exportArn !== exportArn)) return invalid('scope');
  const months = new Set<string>();
  const sources:AwsFocusSource[] = [];
  for (const archive of archives) {
    if (months.has(archive.billingMonth)) return invalid('duplicate_month',archive.billingMonth);
    months.add(archive.billingMonth);
    const decoded = await readProvenArchive(archive);
    if (decoded.state !== 'ready') return invalid(decoded.state,archive.billingMonth);
    sources.push(decoded.source);
  }
  const result = buildAwsFocusCostUsageExport(sources);
  if (result.state === 'invalid') return result;
  if (result.exportArn !== exportArn || result.months.length !== archives.length) return invalid('archive');
  for (const [index,month] of result.months.entries()) {
    const archive = archives[index]!;
    if (month.billingMonth !== archive.billingMonth || month.executionId !== archive.executionId || month.rowCount !== archive.rowCount) {
      return invalid('archive',archive.billingMonth);
    }
  }
  return result;
}
