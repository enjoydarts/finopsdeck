import {decryptCredentials,digestToken,encryptCredentials} from '../../../../../packages/core/src/security.ts';
import {
  normalizeGcpBillingTimestamp,parseGcpBillingExport,parseGcpFocusBillingExport,
  type GcpBillingDataset,type GcpBillingIssue,type GcpBillingSource
} from './gcp-billing-format.ts';

const previewTtl = 15 * 60_000;
const historyPageSize = 20;
const rowPageSize = 50;
export const gcpBillingPreviewFormLimit = 2 * 1024 * 1024;
// Reserve 1 KiB for bounded metadata and record overhead within the 1.8 MB row budget.
const archiveByteLimit = 1_800_000 - 1024;
const encoder = new TextEncoder();

type Scope = GcpBillingDataset['scope'];
type Report<Row,Total> = {rows:Row[]; totals:Total[]; parts:GcpBillingDataset['parts']};
type Parsed<Row,Total> =
  | {state:'ready'; dataset:Pick<GcpBillingDataset,'scope'|'capturedAt'|'semanticKey'> & Report<Row,Total>}
  | {state:'invalid'; issues:GcpBillingIssue[]};
interface BatchRow extends Scope {
  id:string;
  capturedAt:string;
  createdAt:string;
  undoneAt:string|null;
  active:number;
  rowCount:number;
}

const columns = `b.id,b.account_id AS accountId,b.invoice_month AS invoiceMonth,b.captured_at AS capturedAt,
  b.created_at AS createdAt,b.undone_at AS undoneAt,b.row_count AS rowCount`;
const asBatch = (row:BatchRow) => ({...row,active:row.active === 1});
type Confirmation = {state:'saved';id:string} | {state:'expired' | 'conflict' | 'unchanged' | 'older' | 'undone'};

function archive(source:GcpBillingSource,dataset:Report<unknown,unknown>) {
  const {rows,totals,parts} = dataset;
  const sourceParts = JSON.stringify(source.parts);
  const report = JSON.stringify({rows,totals,parts});
  const bytes = encoder.encode(sourceParts).byteLength + encoder.encode(report).byteLength;
  return bytes > archiveByteLimit ? null : {sourceParts,report};
}

// The format is selected by the route. Only these two fixed sets of table names enter SQL.
function createArchive<Row,Total>(format:'standard'|'focus',parse:(source:GcpBillingSource)=>Parsed<Row,Total>) {
  const prefix = format === 'standard' ? 'gcp_billing' : 'gcp_focus';
  const batches = prefix + '_batches';
  const scopes = prefix + '_scopes';
  const context = (origin:string) => `gcp-billing:${format}:replacement:v1:${origin}`;
  const current = `b.undone_at IS NULL AND b.id=(SELECT newest.id FROM ${batches} newest
    WHERE newest.account_id=b.account_id AND newest.invoice_month=b.invoice_month AND newest.undone_at IS NULL
    ORDER BY newest.captured_at DESC LIMIT 1)`;

  async function scopeState(db:D1Database,scope:Scope,capturedAt:string,semanticHash:string) {
    const row = await db.prepare(`SELECT ${columns},b.id IS NOT NULL AS active,COALESCE(s.revision,0) AS revision,
        COALESCE(b.captured_at=?3 AND b.semantic_hash=?4,0) AS duplicate,
        EXISTS (SELECT 1 FROM ${batches} h WHERE h.account_id=?1 AND h.invoice_month=?2
          AND h.captured_at=?3 AND h.semantic_hash<>?4) AS captureCollision
      FROM (SELECT ?1 AS account_id,?2 AS invoice_month) request
      LEFT JOIN ${scopes} s USING (account_id,invoice_month)
      LEFT JOIN ${batches} b ON b.id=(SELECT newest.id FROM ${batches} newest
        WHERE newest.account_id=?1 AND newest.invoice_month=?2 AND newest.undone_at IS NULL
        ORDER BY newest.captured_at DESC LIMIT 1)
    `).bind(scope.accountId,scope.invoiceMonth,capturedAt,semanticHash)
      .first<(BatchRow | {id:null}) & {revision:number;duplicate:number;captureCollision:number}>();
    if (!row) throw new Error(prefix + '_scope_unavailable');
    const {revision,duplicate,captureCollision,...batch} = row;
    const previous = batch.id === null ? null : asBatch(batch);
    const older = (previous !== null && capturedAt <= previous.capturedAt) || captureCollision === 1;
    return {revision,duplicate:duplicate === 1,older,previous};
  }

  async function list(db:D1Database,before?:string) {
    const anchor = before && await db.prepare(`SELECT id,created_at AS createdAt FROM ${batches} WHERE id=?`)
      .bind(before).first<{id:string;createdAt:string}>();
    const {results} = await db.prepare(`SELECT ${columns},(${current}) AS active FROM ${batches} b
      ${anchor ? 'WHERE (b.created_at,b.id) < (?,?)' : ''}
      ORDER BY b.created_at DESC,b.id DESC LIMIT ?
    `).bind(...(anchor ? [anchor.createdAt,anchor.id] : []),historyPageSize+1).all<BatchRow>();
    const items = results.slice(0,historyPageSize).map(asBatch);
    return {items,before:anchor ? anchor.id : null,next:results.length > historyPageSize ? items.at(-1)!.id : null};
  }

  async function load(db:D1Database,id:string,requestedPage = 1) {
    const requested = Number.isSafeInteger(requestedPage) ? Math.max(1,requestedPage) : 1;
    const result = await db.prepare(`WITH selected AS (
        SELECT *,CASE WHEN undone_at IS NULL THEN CAST((row_count+?2-1)/?2 AS INTEGER) ELSE 1 END AS totalPages
        FROM ${batches} WHERE id=?1
      ), paged AS (SELECT *,MIN(?3,totalPages) AS page FROM selected)
      SELECT ${columns},(${current}) AS active,b.page,b.totalPages,
        COALESCE(b.report -> '$.totals','[]') AS totals,COALESCE(b.report -> '$.parts','[]') AS parts,
        (SELECT json_group_array(json(r.value) ORDER BY r.key)
         FROM json_each(b.report,'$.rows') r WHERE r.key>=(b.page-1)*?2 AND r.key<b.page*?2) AS rows
      FROM paged b`).bind(id,rowPageSize,requested)
      .first<BatchRow & {rows:string;totals:string;parts:string;page:number;totalPages:number}>();
    if (!result) return null;
    const {rows,totals,parts,page,totalPages,...batch} = result;
    const report:Report<Row,Total> = {rows:JSON.parse(rows),totals:JSON.parse(totals),parts:JSON.parse(parts)};
    return {batch:asBatch(batch),...report,page,totalPages};
  }

  async function loadSource(db:D1Database,id:string,part:string) {
    const file = await db.prepare(`SELECT p.value ->> '$.text' AS source
      FROM ${batches} b,json_each(b.source_parts) p
      WHERE b.id=? AND b.undone_at IS NULL AND p.value ->> '$.name'=?`).bind(id,part).first<{source:string}>();
    return file && {source:file.source};
  }

  async function preview(db:D1Database,key:string,origin:string,source:GcpBillingSource,now:string) {
    const parsed = parse(source);
    if (parsed.state !== 'ready') return parsed;
    const {scope,capturedAt,rows,totals,parts,semanticKey} = parsed.dataset;
    const horizon = normalizeGcpBillingTimestamp(now);
    if (!horizon || capturedAt > horizon) {
      const issues:GcpBillingIssue[] = [{code:'date',column:'capturedAt'}];
      return {state:'invalid' as const,issues};
    }
    if (!archive(source,parsed.dataset)) return {state:'limit' as const};
    // The caller can reuse or mutate its upload object after the first await.
    const sourceSnapshot = JSON.stringify(source);
    const state = await scopeState(db,scope,capturedAt,await digestToken(semanticKey));
    if (state.duplicate) return {state:'unchanged' as const};
    if (state.older) return {state:'older' as const};
    const token = await encryptCredentials(key,context(origin),{id:crypto.randomUUID(),source:sourceSnapshot,
      revision:String(state.revision),expiresAt:new Date(Date.parse(horizon) + previewTtl).toISOString()});
    if (token.length + 256 > gcpBillingPreviewFormLimit) return {state:'limit' as const};
    return {state:'ready' as const,preview:{token,scope,capturedAt,rows:rows.slice(0,rowPageSize),
      totals,parts,previous:state.previous,rowCount:rows.length}};
  }

  async function confirm(db:D1Database,key:string,origin:string,token:string,now:string):Promise<Confirmation> {
    if (token.length > gcpBillingPreviewFormLimit || !/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(token)) return {state:'expired'};
    let draft:Record<string,string>;
    let source:GcpBillingSource;
    try {
      draft = await decryptCredentials(key,context(origin),token);
      source = JSON.parse(draft.source!);
    } catch { return {state:'expired'}; }
    const {id,revision,expiresAt} = draft;
    const version = Number(revision);
    const horizon = normalizeGcpBillingTimestamp(now);
    const expiry = normalizeGcpBillingTimestamp(expiresAt);
    if (!id || !expiry || !horizon || expiry <= horizon || !Number.isSafeInteger(version) || version < 0) return {state:'expired'};
    const parsed = parse(source);
    if (parsed.state !== 'ready' || parsed.dataset.capturedAt > horizon) return {state:'expired'};
    const stored = archive(source,parsed.dataset);
    if (!stored) return {state:'expired'};
    const {scope,rows,capturedAt,semanticKey} = parsed.dataset;
    const [fingerprint,semanticHash] = await Promise.all([digestToken(draft.source!),digestToken(semanticKey)]);

    // The insert and trigger run as one statement. Every insertion or undo increments the
    // revision, including undo operations which restore exactly the previewed batch.
    const {meta} = await db.prepare(`INSERT INTO ${batches}(id,account_id,invoice_month,captured_at,
      created_at,row_count,source_hash,semantic_hash,source_parts,report)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10
      WHERE COALESCE((SELECT revision FROM ${scopes} WHERE account_id=?2 AND invoice_month=?3),0)=?11
        AND NOT EXISTS (SELECT 1 FROM ${batches}
          WHERE account_id=?2 AND invoice_month=?3 AND undone_at IS NULL AND captured_at>=?4)
        AND NOT EXISTS (SELECT 1 FROM ${batches}
          WHERE account_id=?2 AND invoice_month=?3 AND captured_at=?4 AND semantic_hash<>?8)
      ON CONFLICT(id) DO NOTHING
    `).bind(id,scope.accountId,scope.invoiceMonth,capturedAt,horizon,rows.length,fingerprint,semanticHash,
      stored.sourceParts,stored.report,version).run();
    if (meta.changes) return {state:'saved',id};
    const prior = await db.prepare(`SELECT source_hash AS sourceHash,undone_at AS undoneAt FROM ${batches} WHERE id=?`)
      .bind(id).first<{sourceHash:string;undoneAt:string|null}>();
    if (prior?.sourceHash === fingerprint) return prior.undoneAt ? {state:'undone'} : {state:'saved',id};
    const state = await scopeState(db,scope,capturedAt,semanticHash);
    return state.duplicate ? {state:'unchanged'} : {state:'conflict'};
  }

  async function undo(db:D1Database,id:string,now:string) {
    const horizon = normalizeGcpBillingTimestamp(now);
    if (!horizon) return false;
    const {meta} = await db.prepare(`UPDATE ${batches} SET undone_at=COALESCE(undone_at,?1),
      source_parts=NULL,report=NULL WHERE id=?2 AND created_at<=?1`).bind(horizon,id).run();
    return Boolean(meta.changes);
  }

  return {list,load,loadSource,preview,confirm,undo};
}

export const {
  list:listGcpBillingImports,load:loadGcpBillingImport,loadSource:loadGcpBillingSource,
  preview:createGcpBillingPreview,confirm:confirmGcpBillingImport,undo:undoGcpBillingImport
} = createArchive('standard',parseGcpBillingExport);
export const gcpFocusArchive = createArchive('focus',parseGcpFocusBillingExport);
