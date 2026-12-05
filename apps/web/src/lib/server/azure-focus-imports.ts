import {decryptCredentials,digestToken,encryptCredentials} from '../../../../../packages/core/src/security.ts';
import {parseAzureFocusExport,type AzureFocusDataset,type AzureFocusIssue,type AzureFocusSource} from './azure-focus-format.ts';

const context = (origin:string) => 'azure-focus:1.0r2:replacement:' + origin;
const previewTtl = 15 * 60_000;
const historyPageSize = 20;
const rowPageSize = 50;
export const azureFocusPreviewFormLimit = 2 * 1024 * 1024;
// Leave room in D1's 2 MB row limit for the other columns and SQLite record overhead.
const archiveByteLimit = 1_800_000;
const encoder = new TextEncoder();

type Scope = AzureFocusDataset['scope'];
type Report = Pick<AzureFocusDataset,'rows' | 'totals' | 'parts'>;
interface BatchRow extends Scope {
  id:string;
  runId:string;
  deliveredAt:string;
  createdAt:string;
  undoneAt:string|null;
  active:number;
  rowCount:number;
}

const scopeKey = (scope:Scope) => JSON.stringify([scope.resourceId,scope.periodStart,scope.periodEnd]);
const columns = `b.id,b.resource_id AS resourceId,b.period_start AS periodStart,b.period_end AS periodEnd,
  b.run_id AS runId,b.delivered_at AS deliveredAt,b.created_at AS createdAt,b.undone_at AS undoneAt,b.row_count AS rowCount`;
const current = `b.undone_at IS NULL AND b.id=(SELECT newer.id FROM azure_focus_batches newer
  WHERE newer.scope_key=b.scope_key AND newer.undone_at IS NULL ORDER BY newer.delivered_at DESC LIMIT 1)`;
const asBatch = (row:BatchRow) => ({...row,active:row.active === 1});

// The parser preserves Azure's 100 ns precision. The server clock supplies ISO UTC milliseconds.
function deliveredBy(deliveredAt:string,now:string) {
  const milliseconds = Date.parse(now);
  if (!Number.isFinite(milliseconds)) return false;
  const horizon = new Date(milliseconds).toISOString().replace(/Z$/,'0000Z');
  return deliveredAt <= horizon;
}

async function scopeState(db:D1Database,key:string,runId:string,deliveredAt:string,semanticHash:string) {
  const row = await db.prepare(`SELECT ${columns},b.id IS NOT NULL AS active,COALESCE(s.revision,0) AS revision,
      COALESCE(b.run_id=?2 AND b.delivered_at=?3 AND b.semantic_hash=?4,0) AS duplicate,
      EXISTS(SELECT 1 FROM azure_focus_batches r WHERE r.scope_key=?1 AND r.run_id=?2 AND r.undone_at IS NULL) AS knownRun
    FROM (SELECT ?1 AS key) request
    LEFT JOIN azure_focus_scopes s ON s.scope_key=request.key
    LEFT JOIN azure_focus_batches b ON b.id=(SELECT newest.id FROM azure_focus_batches newest
      WHERE newest.scope_key=request.key AND newest.undone_at IS NULL ORDER BY newest.delivered_at DESC LIMIT 1)
  `).bind(key,runId,deliveredAt,semanticHash).first<(BatchRow | {id:null}) & {revision:number;duplicate:number;knownRun:number}>();
  if (!row) throw new Error('azure_focus_scope_unavailable');
  const {revision,duplicate,knownRun,...batch} = row;
  const previous = batch.id === null ? null : asBatch(batch);
  return {revision,duplicate:duplicate === 1,older:Boolean(knownRun || (previous && deliveredAt <= previous.deliveredAt)),previous};
}

export async function listAzureFocusImports(db:D1Database,before?:string) {
  const anchor = before && await db.prepare('SELECT id,created_at AS createdAt FROM azure_focus_batches WHERE id=?')
    .bind(before).first<{id:string;createdAt:string}>();
  const {results} = await db.prepare(`SELECT ${columns},(${current}) AS active FROM azure_focus_batches b
    ${anchor ? 'WHERE (b.created_at,b.id) < (?,?)' : ''} ORDER BY b.created_at DESC,b.id DESC LIMIT ?
  `).bind(...(anchor ? [anchor.createdAt,anchor.id] : []),historyPageSize + 1).all<BatchRow>();
  const items = results.slice(0,historyPageSize).map(asBatch);
  return {items,before:anchor ? anchor.id : null,next:results.length > historyPageSize ? items.at(-1)!.id : null};
}

export async function loadAzureFocusImport(db:D1Database,id:string,requestedPage = 1) {
  const requested = Number.isSafeInteger(requestedPage) ? Math.max(1,requestedPage) : 1;
  const result = await db.prepare(`WITH selected AS (
      SELECT *,CASE WHEN undone_at IS NULL THEN MAX(1,CAST((row_count+?2-1)/?2 AS INTEGER)) ELSE 1 END AS totalPages
      FROM azure_focus_batches WHERE id=?1
    ), paged AS (SELECT *,MIN(?3,totalPages) AS page FROM selected)
    SELECT ${columns},(${current}) AS active,b.page,b.totalPages,
      COALESCE(b.report -> '$.totals','[]') AS totals,COALESCE(b.report -> '$.parts','[]') AS parts,
      (SELECT json_group_array(json(r.value) ORDER BY r.key)
       FROM json_each(b.report,'$.rows') r WHERE r.key>=(b.page-1)*?2 AND r.key<b.page*?2) AS rows
    FROM paged b`)
    .bind(id,rowPageSize,requested).first<BatchRow & {rows:string;totals:string;parts:string;page:number;totalPages:number}>();
  if (!result) return null;
  const {rows,totals,parts,page,totalPages,...batch} = result;
  const report:Report={rows:JSON.parse(rows),totals:JSON.parse(totals),parts:JSON.parse(parts)};
  return {batch:asBatch(batch),...report,page,totalPages};
}

export async function loadAzureFocusSource(db:D1Database,id:string,part?:string) {
  if (part === undefined) {
    const manifest = await db.prepare('SELECT source_manifest AS source FROM azure_focus_batches WHERE id=? AND undone_at IS NULL')
      .bind(id).first<{source:string}>();
    return manifest && {source:manifest.source,csvSafe:true};
  }
  const file = await db.prepare(`SELECT p.value ->> '$.text' AS source,p.value ->> '$.csvSafe' AS csvSafe
    FROM azure_focus_batches b,json_each(b.source_parts) p
    WHERE b.id=? AND b.undone_at IS NULL AND p.value ->> '$.name'=?`)
    .bind(id,part).first<{source:string;csvSafe:number}>();
  return file && {source:file.source,csvSafe:file.csvSafe === 1};
}

function archive(source:AzureFocusSource,dataset:AzureFocusDataset) {
  const {rows,totals,parts} = dataset;
  const safety = new Map(parts.map(part=>[part.name,part.csvSafe]));
  const sourceParts = JSON.stringify(source.parts.map(part=>({...part,csvSafe:safety.get(part.name) ?? false})));
  const report = JSON.stringify({rows,totals,parts});
  const bytes = [source.manifest,sourceParts,report].reduce((sum,text)=>sum + encoder.encode(text).byteLength,0);
  return bytes > archiveByteLimit ? null : {sourceParts,report};
}

export async function createAzureFocusPreview(db:D1Database,key:string,origin:string,source:AzureFocusSource,now:string) {
  const parsed = parseAzureFocusExport(source);
  if (parsed.state !== 'ready') return parsed;
  const {scope,runId,deliveredAt,rows,totals,parts,semanticKey} = parsed.dataset;
  if (!deliveredBy(deliveredAt,now)) {
    const issues:AzureFocusIssue[] = [{code:'value',column:'submittedTime'}];
    return {state:'invalid' as const,issues};
  }
  if (!archive(source,parsed.dataset)) return {state:'limit' as const};
  const sourceSnapshot = JSON.stringify(source);
  const state = await scopeState(db,scopeKey(scope),runId,deliveredAt,await digestToken(semanticKey));
  if (state.duplicate) return {state:'unchanged' as const};
  if (state.older) return {state:'older' as const};
  const token = await encryptCredentials(key,context(origin),{id:crypto.randomUUID(),source:sourceSnapshot,
    revision:String(state.revision),expiresAt:new Date(Date.parse(now) + previewTtl).toISOString()});
  if (token.length + 256 > azureFocusPreviewFormLimit) return {state:'limit' as const};
  return {state:'ready' as const,preview:{token,scope,runId,deliveredAt,rows:rows.slice(0,rowPageSize),
    totals,parts,previous:state.previous,rowCount:rows.length}};
}

type Confirmation = {state:'saved';id:string} | {state:'expired' | 'conflict' | 'unchanged' | 'older' | 'undone'};

export async function confirmAzureFocusImport(db:D1Database,key:string,origin:string,token:string,now:string):Promise<Confirmation> {
  if (token.length > azureFocusPreviewFormLimit || !/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(token)) return {state:'expired'};
  let draft:Record<string,string>;
  let source:AzureFocusSource;
  try {
    draft = await decryptCredentials(key,context(origin),token);
    source = JSON.parse(draft.source!);
  } catch { return {state:'expired'}; }
  const {id,revision,expiresAt} = draft;
  const version = Number(revision);
  if (!id || !expiresAt || expiresAt <= now || !Number.isSafeInteger(version) || version < 0) return {state:'expired'};
  const parsed = parseAzureFocusExport(source);
  if (parsed.state !== 'ready' || !deliveredBy(parsed.dataset.deliveredAt,now)) return {state:'expired'};
  const stored = archive(source,parsed.dataset);
  if (!stored) return {state:'expired'};
  const {scope,rows,runId,deliveredAt,semanticKey} = parsed.dataset;
  const scopeId = scopeKey(scope);
  const [fingerprint,semanticHash] = await Promise.all([digestToken(draft.source!),digestToken(semanticKey)]);

  let failure:unknown;
  try {
    const {meta} = await db.prepare(`INSERT INTO azure_focus_batches(id,scope_key,resource_id,period_start,period_end,run_id,
      delivered_at,created_at,row_count,source_hash,semantic_hash,source_manifest,source_parts,report)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14
      WHERE COALESCE((SELECT revision FROM azure_focus_scopes WHERE scope_key=?2),0)=?15
        AND NOT EXISTS (SELECT 1 FROM azure_focus_batches b WHERE b.scope_key=?2 AND b.undone_at IS NULL
          AND (b.delivered_at>=?7 OR b.run_id=?6))
      ON CONFLICT(id) DO NOTHING
    `).bind(id,scopeId,scope.resourceId,scope.periodStart,scope.periodEnd,runId,deliveredAt,now,rows.length,
      fingerprint,semanticHash,source.manifest,stored.sourceParts,stored.report,version).run();
    if (meta.changes) return {state:'saved',id};
  } catch (cause) {
    failure = cause;
  }
  const prior = await db.prepare('SELECT source_hash AS sourceHash,undone_at AS undoneAt FROM azure_focus_batches WHERE id=?')
    .bind(id).first<{sourceHash:string;undoneAt:string|null}>();
  if (prior?.sourceHash === fingerprint) return prior.undoneAt ? {state:'undone'} : {state:'saved',id};
  const state = await scopeState(db,scopeId,runId,deliveredAt,semanticHash);
  if (state.duplicate) return {state:'unchanged'};
  if (state.revision !== version) return {state:'conflict'};
  if (state.older) return {state:'older'};
  if (failure !== undefined) throw failure;
  return {state:'conflict'};
}

export async function undoAzureFocusImport(db:D1Database,id:string,now:string) {
  const {meta} = await db.prepare(`UPDATE azure_focus_batches SET undone_at=COALESCE(undone_at,?1),
    source_manifest=NULL,source_parts=NULL,report=NULL WHERE id=?2 AND created_at<=?1`).bind(now,id).run();
  return Boolean(meta.changes);
}
