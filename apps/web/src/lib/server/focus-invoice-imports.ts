import {decryptCredentials,digestToken,encryptCredentials} from '../../../../../packages/core/src/security.ts';
import {parseFocusInvoiceCsv,type FocusInvoiceDataset} from './focus-invoice-format.ts';

const context = (origin:string) => 'focus-invoice-detail:v1.4:replacement:' + origin;
const previewTtl = 15 * 60_000;
const pageSize = 20;
export const focusPreviewFormLimit = 512 * 1024;

type Scope = FocusInvoiceDataset['scope'];
type Report = Pick<FocusInvoiceDataset,'rows' | 'totals'>;
interface BatchRow extends Scope {
  id: string;
  deliveredAt: string;
  createdAt: string;
  undoneAt: string | null;
  active: number;
  csvSafe: number;
  rowCount: number;
}

const scopeKey = (scope:Scope) => JSON.stringify([scope.issuer,scope.accountId,scope.periodStart,scope.periodEnd]);
const columns = `b.id,b.issuer,b.account_id AS accountId,b.period_start AS periodStart,b.period_end AS periodEnd,
  b.delivered_at AS deliveredAt,b.created_at AS createdAt,b.undone_at AS undoneAt,b.csv_safe AS csvSafe,b.row_count AS rowCount`;
const current = `b.undone_at IS NULL AND b.id=(SELECT newer.id FROM focus_invoice_batches newer
  WHERE newer.scope_key=b.scope_key AND newer.undone_at IS NULL ORDER BY newer.delivered_at DESC LIMIT 1)`;
const asBatch = (row:BatchRow) => ({...row,active:row.active === 1,csvSafe:row.csvSafe === 1});

function deliveryInstant(value:string,now:string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) || value.startsWith('0000')) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const canonical = new Date(time).toISOString();
  return canonical === (value.length === 20 ? value.slice(0,-1) + '.000Z' : value) && canonical <= now ? canonical : null;
}

async function scopeState(db:D1Database,key:string,deliveredAt:string,semanticHash:string) {
  const row = await db.prepare(`SELECT ${columns},b.id IS NOT NULL AS active,COALESCE(s.revision,0) AS revision,
    COALESCE(b.delivered_at=?2 AND b.semantic_hash=?3,0) AS duplicate
    FROM (SELECT ?1 AS key) request
    LEFT JOIN focus_invoice_scopes s ON s.scope_key=request.key
    LEFT JOIN focus_invoice_batches b ON b.id=(SELECT newest.id FROM focus_invoice_batches newest
      WHERE newest.scope_key=request.key AND newest.undone_at IS NULL ORDER BY newest.delivered_at DESC LIMIT 1)
  `).bind(key,deliveredAt,semanticHash).first<(BatchRow | {id:null}) & {revision:number;duplicate:number}>();
  if (!row) throw new Error('focus_scope_unavailable');
  const {revision,duplicate,...batch} = row;
  return {revision,duplicate:duplicate === 1,previous:batch.id === null ? null : asBatch(batch)};
}

export async function listFocusInvoiceImports(db:D1Database,before?:string) {
  const anchor = before && await db.prepare('SELECT id,created_at AS createdAt FROM focus_invoice_batches WHERE id=?')
    .bind(before).first<{id:string;createdAt:string}>();
  const {results} = await db.prepare(`SELECT ${columns},(${current}) AS active FROM focus_invoice_batches b
    ${anchor ? 'WHERE (b.created_at,b.id) < (?,?)' : ''} ORDER BY b.created_at DESC,b.id DESC LIMIT ?
  `).bind(...(anchor ? [anchor.createdAt,anchor.id] : []),pageSize + 1).all<BatchRow>();
  const items = results.slice(0,pageSize).map(asBatch);
  return {items,before:anchor ? anchor.id : null,next:results.length > pageSize ? items.at(-1)!.id : null};
}

export async function loadFocusInvoiceImport(db:D1Database,id:string) {
  const result = await db.prepare(`SELECT ${columns},(${current}) AS active,b.report,b.source_hash AS sourceHash
    FROM focus_invoice_batches b WHERE b.id=?`).bind(id).first<BatchRow & {report:string|null;sourceHash:string}>();
  if (!result) return null;
  const {report,sourceHash,...batch} = result;
  const data:Report = report === null ? {rows:[],totals:[]} : JSON.parse(report);
  return {batch:asBatch(batch),sourceHash,...data};
}

export async function loadFocusInvoiceSource(db:D1Database,id:string) {
  const result = await db.prepare(`SELECT source_csv AS source,csv_safe AS csvSafe FROM focus_invoice_batches
    WHERE id=? AND undone_at IS NULL`).bind(id).first<{source:string;csvSafe:number}>();
  return result ? {source:result.source,csvSafe:result.csvSafe === 1} : null;
}

export async function createFocusInvoicePreview(db:D1Database,key:string,origin:string,source:string,delivery:string,now:string) {
  const deliveredAt = deliveryInstant(delivery,now);
  if (!deliveredAt) return {state:'delivery' as const};
  const parsed = parseFocusInvoiceCsv(source);
  if (parsed.state !== 'ready') return parsed;
  const {scope,rows,totals,csvSafe,semanticKey} = parsed.dataset;
  const {revision,duplicate,previous} = await scopeState(db,scopeKey(scope),deliveredAt,await digestToken(semanticKey));
  if (duplicate) return {state:'unchanged' as const};
  if (previous && deliveredAt <= previous.deliveredAt) return {state:'older' as const};
  const token = await encryptCredentials(key,context(origin),{id:crypto.randomUUID(),source,deliveredAt,
    revision:String(revision),expiresAt:new Date(Date.parse(now) + previewTtl).toISOString()});
  if (token.length + 64 > focusPreviewFormLimit) return {state:'limit' as const};
  return {state:'ready' as const,preview:{token,scope,deliveredAt,rows,totals,csvSafe,previous}};
}

type Saved = {state:'saved';id:string} | {state:'expired' | 'conflict' | 'unchanged' | 'older' | 'undone'};

export async function confirmFocusInvoiceImport(db:D1Database,key:string,origin:string,token:string,now:string):Promise<Saved> {
  if (token.length > focusPreviewFormLimit || !/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(token)) return {state:'expired'};
  let draft:Record<string,string>;
  try { draft = await decryptCredentials(key,context(origin),token); }
  catch { return {state:'expired'}; }
  const {id,source,deliveredAt,revision,expiresAt} = draft;
  const version = Number(revision);
  if (!id || !source || !expiresAt || expiresAt <= now || !deliveredAt || deliveredAt > now
    || !Number.isSafeInteger(version) || version < 0) return {state:'expired'};
  const parsed = parseFocusInvoiceCsv(source);
  if (parsed.state !== 'ready') return {state:'expired'};
  const {scope,rows,totals,csvSafe,semanticKey} = parsed.dataset;
  const scopeId = scopeKey(scope);
  const [fingerprint,semanticHash] = await Promise.all([digestToken(source),digestToken(semanticKey)]);

  let failure:unknown;
  try {
    const {meta} = await db.prepare(`INSERT INTO focus_invoice_batches(id,scope_key,issuer,account_id,period_start,period_end,
      delivered_at,created_at,row_count,source_hash,semantic_hash,csv_safe,source_csv,report)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14
      WHERE COALESCE((SELECT revision FROM focus_invoice_scopes WHERE scope_key=?2),0)=?15
        AND NOT EXISTS (SELECT 1 FROM focus_invoice_batches existing WHERE existing.scope_key=?2
          AND existing.undone_at IS NULL AND existing.delivered_at>=?7)
      ON CONFLICT(id) DO NOTHING
    `).bind(id,scopeId,scope.issuer,scope.accountId,scope.periodStart,scope.periodEnd,deliveredAt,now,rows.length,
      fingerprint,semanticHash,Number(csvSafe),source,JSON.stringify({rows,totals}),version).run();
    if (meta.changes) return {state:'saved',id};
  } catch (cause) {
    failure = cause;
  }
  const prior = await db.prepare(`SELECT source_hash AS sourceHash,undone_at AS undoneAt FROM focus_invoice_batches WHERE id=?`)
    .bind(id).first<{sourceHash:string;undoneAt:string|null}>();
  if (prior?.sourceHash === fingerprint) return prior.undoneAt ? {state:'undone'} : {state:'saved',id};
  const state = await scopeState(db,scopeId,deliveredAt,semanticHash);
  if (state.duplicate) return {state:'unchanged'};
  if (state.revision !== version) return {state:'conflict'};
  if (state.previous && deliveredAt <= state.previous.deliveredAt) return {state:'older'};
  if (failure !== undefined) throw failure;
  return {state:'conflict'};
}

export async function undoFocusInvoiceImport(db:D1Database,id:string,now:string) {
  const {meta} = await db.prepare(`UPDATE focus_invoice_batches
    SET undone_at=COALESCE(undone_at,?1),source_csv=NULL,report=NULL WHERE id=?2 AND created_at<=?1
  `).bind(now,id).run();
  return Boolean(meta.changes);
}
