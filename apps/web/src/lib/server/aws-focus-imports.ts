import {decryptCredentials,digestToken,encryptCredentials} from '../../../../../packages/core/src/security.ts';
import {parseAwsFocusExport,type AwsFocusDataset} from './aws-focus-format.ts';
import {decodeAwsFocusUpload,type AwsFocusUpload} from './aws-focus-upload.ts';

const context = (origin:string) => 'aws-focus:1.2:execution:v1:' + origin;
const previewTtl = 15 * 60_000;
const historyPageSize = 20;
const rowPageSize = 50;
export const awsFocusPreviewFormLimit = 1024 * 1024;
// Reserve room for SQLite record overhead and keep each import below D1's 2 MB row limit.
const archiveByteLimit = 1_800_000;
const encoder = new TextEncoder();

type Scope = AwsFocusDataset['scope'];
type Report = Pick<AwsFocusDataset,'rows' | 'totals' | 'parts'>;
interface BatchRow extends Scope {
  id:string;
  executionId:string;
  createdAt:string;
  undoneAt:string|null;
  rowCount:number;
}
const columns = `id,export_arn AS exportArn,billing_month AS billingMonth,execution_id AS executionId,
  created_at AS createdAt,undone_at AS undoneAt,row_count AS rowCount`;

async function existingExecution(db:D1Database,scope:Scope,executionId:string) {
  return db.prepare(`SELECT id,source_hash AS sourceHash,undone_at AS undoneAt FROM aws_focus_batches
    WHERE export_arn=? AND billing_month=? AND execution_id=?`)
    .bind(scope.exportArn,scope.billingMonth,executionId).first<{id:string;sourceHash:string;undoneAt:string|null}>();
}

function classifyExisting(prior:{sourceHash:string;undoneAt:string|null},hash:string):'undone'|'conflict'|'unchanged' {
  if (prior.undoneAt !== null) return 'undone';
  return prior.sourceHash === hash ? 'unchanged' : 'conflict';
}

export async function listAwsFocusImports(db:D1Database,before?:string) {
  const anchor = before && await db.prepare('SELECT id,created_at AS createdAt FROM aws_focus_batches WHERE id=?')
    .bind(before).first<{id:string;createdAt:string}>();
  const {results} = await db.prepare(`SELECT ${columns} FROM aws_focus_batches
    ${anchor ? 'WHERE (created_at,id) < (?,?)' : ''}
    ORDER BY created_at DESC,id DESC LIMIT ?`)
    .bind(...(anchor ? [anchor.createdAt,anchor.id] : []),historyPageSize+1).all<BatchRow>();
  const items = results.slice(0,historyPageSize);
  return {items,before:anchor ? anchor.id : null,next:results.length > historyPageSize ? items.at(-1)!.id : null};
}

export async function loadAwsFocusImport(db:D1Database,id:string,requestedPage = 1) {
  const requested = Number.isSafeInteger(requestedPage) ? Math.max(1,requestedPage) : 1;
  const result = await db.prepare(`WITH selected AS (
      SELECT *,CASE WHEN undone_at IS NULL THEN MAX(1,CAST((row_count+?2-1)/?2 AS INTEGER)) ELSE 1 END AS totalPages
      FROM aws_focus_batches WHERE id=?1
    ), paged AS (SELECT *,MIN(?3,totalPages) AS page FROM selected)
    SELECT ${columns},page,totalPages,
      COALESCE(report -> '$.totals','[]') AS totals,COALESCE(report -> '$.parts','[]') AS parts,
      (SELECT json_group_array(json(r.value) ORDER BY r.key) FROM json_each(report,'$.rows') r
       WHERE r.key>=(page-1)*?2 AND r.key<page*?2) AS rows
    FROM paged`).bind(id,rowPageSize,requested)
    .first<BatchRow & {rows:string;totals:string;parts:string;page:number;totalPages:number}>();
  if (!result) return null;
  const {rows,totals,parts,page,totalPages,...batch} = result;
  const report:Report = {rows:JSON.parse(rows),totals:JSON.parse(totals),parts:JSON.parse(parts)};
  return {batch,...report,page,totalPages};
}

export async function loadAwsFocusSource(db:D1Database,id:string,part?:string) {
  if (part === undefined) {
    const receipt = await db.prepare('SELECT source_manifest AS source FROM aws_focus_batches WHERE id=? AND undone_at IS NULL')
      .bind(id).first<{source:string}>();
    return receipt && {source:receipt.source,csvSafe:true};
  }
  const file = await db.prepare(`SELECT p.value ->> '$.gzip' AS source,p.value ->> '$.csvSafe' AS csvSafe
    FROM aws_focus_batches b,json_each(b.source_parts) p
    WHERE b.id=? AND b.undone_at IS NULL AND p.value ->> '$.name'=?`)
    .bind(id,part).first<{source:string;csvSafe:number}>();
  return file && {source:file.source,csvSafe:file.csvSafe === 1};
}

async function archive(source:AwsFocusUpload) {
  const decoded = await decodeAwsFocusUpload(source);
  if (decoded.state !== 'ready') return decoded;
  const parsed = parseAwsFocusExport(decoded.source);
  if (parsed.state !== 'ready') return parsed;
  const {scope,rows,totals,parts,executionId} = parsed.dataset;
  for (const part of parts) if (decoded.textOnly.includes(part.name)) part.csvSafe = false;
  const safety = new Map(parts.map(part => [part.name,part.csvSafe]));
  const sourceParts = JSON.stringify(source.parts.map(part => ({...part,csvSafe:safety.get(part.name) ?? false})));
  const report = JSON.stringify({invoiceEvidenceVersion:1,rows,totals,parts});
  // Validated part names, base64 and identity fields are ASCII. Only the manifest and report may contain UTF-8.
  const bytes = sourceParts.length + scope.exportArn.length + scope.billingMonth.length + executionId.length
    + encoder.encode(source.manifest).byteLength + encoder.encode(report).byteLength;
  if (bytes > archiveByteLimit) return {state:'limit' as const};
  return {state:'ready' as const,dataset:parsed.dataset,sourceParts,report};
}

export async function createAwsFocusPreview(db:D1Database,key:string,origin:string,upload:AwsFocusUpload,now:string) {
  // Snapshot before decoding yields. Canonical part order makes the fingerprint independent of file-picker order.
  const source:AwsFocusUpload = {manifest:upload.manifest,parts:upload.parts.map(({name,gzip}) => ({name,gzip}))};
  source.parts.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const stored = await archive(source);
  if (stored.state !== 'ready') return stored;
  const {scope,executionId,rows,totals,parts} = stored.dataset;
  const sourceSnapshot = JSON.stringify(source);
  const prior = await existingExecution(db,scope,executionId);
  if (prior) return {state:classifyExisting(prior,await digestToken(sourceSnapshot))};
  const token = await encryptCredentials(key,context(origin),{
    id:crypto.randomUUID(),source:sourceSnapshot,expiresAt:new Date(Date.parse(now)+previewTtl).toISOString()
  });
  if (token.length+256 > awsFocusPreviewFormLimit) return {state:'limit' as const};
  return {state:'ready' as const,preview:{token,scope,executionId,parts,totals,rows:rows.slice(0,rowPageSize),rowCount:rows.length}};
}

type Confirmation = {state:'saved';id:string} | {state:'expired'|'conflict'|'unchanged'|'undone'};

export async function confirmAwsFocusImport(db:D1Database,key:string,origin:string,token:string,now:string):Promise<Confirmation> {
  if (token.length > awsFocusPreviewFormLimit || !/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+(?![\s\S])/.test(token)) return {state:'expired'};
  let draft:Record<string,string>;
  let source:AwsFocusUpload;
  try {
    draft = await decryptCredentials(key,context(origin),token);
    source = JSON.parse(draft.source!);
  } catch { return {state:'expired'}; }
  const {id,expiresAt} = draft;
  const time = Date.parse(now);
  if (!id || !expiresAt || !Number.isFinite(time) || !(time < Date.parse(expiresAt))) return {state:'expired'};
  const stored = await archive(source);
  if (stored.state !== 'ready') return {state:'expired'};
  const {scope,executionId,dataVersion,rows} = stored.dataset;
  const hash = await digestToken(draft.source!);
  const {meta} = await db.prepare(`INSERT INTO aws_focus_batches(id,export_arn,billing_month,execution_id,
    data_version,created_at,row_count,source_hash,source_manifest,source_parts,report) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(export_arn,billing_month,execution_id) DO NOTHING`)
    .bind(id,scope.exportArn,scope.billingMonth,executionId,dataVersion,new Date(time).toISOString(),rows.length,
      hash,source.manifest,stored.sourceParts,stored.report).run();
  if (meta.changes) return {state:'saved',id};
  const prior = await existingExecution(db,scope,executionId);
  if (!prior) throw new Error('aws_focus_execution_unavailable');
  const state = classifyExisting(prior,hash);
  return state === 'unchanged' && prior.id === id ? {state:'saved',id} : {state};
}

export async function undoAwsFocusImport(db:D1Database,id:string,now:string) {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) return false;
  const timestamp = new Date(time).toISOString();
  const {meta} = await db.prepare(`UPDATE aws_focus_batches SET undone_at=?1,
    source_manifest=NULL,source_parts=NULL,report=NULL WHERE id=?2 AND created_at<=?1 AND undone_at IS NULL`)
    .bind(timestamp,id).run();
  if (meta.changes) return true;
  const tombstone = await db.prepare('SELECT 1 FROM aws_focus_batches WHERE id=? AND undone_at<=?')
    .bind(id,timestamp).first();
  return tombstone !== null;
}
