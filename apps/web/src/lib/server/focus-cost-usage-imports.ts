import {decryptCredentials,digestToken,encryptCredentials} from '../../../../../packages/core/src/security.ts';
import {focusCostUsageLimits,parseFocusCostUsageCsv,type FocusCostUsageDataset} from './focus-cost-usage-format.ts';
import {focusCostUsageCapabilities,focusCostUsageRuleRevision,type FocusCostUsageApplicability} from './focus-cost-usage-rules.ts';

export {type FocusCostUsageApplicability};
const datasetVersion = '1.3';
const previewTtl = 15 * 60_000;
const pageSize = 20;
const scopeFieldLimit = 2048;
const reportLimit = 256 * 1024;
const applicabilityLimit = 4096;
export const focusCostUsagePreviewFormLimit = 384 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const batchId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const capabilities = new Set<string>(focusCostUsageCapabilities);

type Scope = FocusCostUsageDataset['scope'];
type Report = Pick<FocusCostUsageDataset,'totals' | 'validation'>;
interface Actor {
  origin: string;
  actorId: string;
}
interface BatchRow extends Scope {
  id: string;
  datasetVersion: string;
  deliveredAt: string;
  createdAt: string;
  undoneAt: string | null;
  active: number;
  csvSafe: number;
  rowCount: number;
  columnCount: number;
  sourceBytes: number;
}
type StoredSource = BatchRow & {
  rawSource: string | null; bytes: number; scopeKey: string; sourceHash: string; semanticHash: string;
  report: string | null; applicability: string | null; validationRevision: string; revision: number;
};

const context = ({origin,actorId}: Actor) => JSON.stringify(['focus-cost-and-usage',datasetVersion,'replacement',origin,actorId]);
const scopeKey = ({issuer,accountId,periodStart,periodEnd}: Scope) =>
  JSON.stringify(['focus-cost-and-usage',datasetVersion,issuer,accountId,periodStart,periodEnd]);
const columns = `b.id,b.dataset_version AS datasetVersion,b.issuer,b.account_id AS accountId,
  b.period_start AS periodStart,b.period_end AS periodEnd,b.delivered_at AS deliveredAt,b.created_at AS createdAt,
  b.undone_at AS undoneAt,b.csv_safe AS csvSafe,b.row_count AS rowCount,b.column_count AS columnCount,b.source_bytes AS sourceBytes`;
const current = `b.undone_at IS NULL AND b.id=(SELECT newest.id FROM focus_cost_usage_batches newest
  WHERE newest.scope_key=b.scope_key AND newest.undone_at IS NULL ORDER BY newest.delivered_at DESC LIMIT 1)`;
const asBatch = (row:BatchRow) => ({...row,active:row.active===1,csvSafe:row.csvSafe===1});
const reportFor = ({totals,validation}:FocusCostUsageDataset):Report => ({totals,validation});
const semanticDigest = ({semanticKey}:FocusCostUsageDataset) =>
  digestToken('focus-cost-and-usage:1.3:semantic-key/1\n'+semanticKey);

function utcInstant(value:string|undefined) {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) || value.startsWith('0000')) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const canonical = new Date(time).toISOString();
  return canonical === (value.length===20 ? value.slice(0,-1)+'.000Z' : value) ? canonical : null;
}

function readApplicability(input:unknown):FocusCostUsageApplicability | null {
  if (input===undefined) return {};
  if (input===null || typeof input!=='object' || Object.getPrototypeOf(input)!==Object.prototype) return null;
  if (Object.entries(input).some(([key,value])=>!capabilities.has(key) || typeof value!=='boolean')) return null;
  const evidence = input as FocusCostUsageApplicability;
  return Object.fromEntries(focusCostUsageCapabilities.flatMap(key=>Object.hasOwn(evidence,key) ? [[key,evidence[key]]] : []));
}

function parseApplicability(stored:string|undefined|null) {
  if (!stored || stored.length>applicabilityLimit) return null;
  try { return readApplicability(JSON.parse(stored)); } catch { return null; }
}

function archiveReport(dataset:FocusCostUsageDataset) {
  const {scope} = dataset;
  // Bound the metadata returned by history independently of the source bytes.
  if ([scope.issuer,scope.accountId].some(field=>field.includes('\0') || encoder.encode(field).length>scopeFieldLimit)) return null;
  const report = JSON.stringify(reportFor(dataset));
  return encoder.encode(report).length<=reportLimit ? report : null;
}

async function scopeState(db:D1Database,key:string,deliveredAt:string) {
  return db.prepare(`SELECT ${columns},b.id IS NOT NULL AS active,COALESCE(s.revision,0) AS revision,
    (SELECT MAX(history.delivered_at) FROM focus_cost_usage_batches history WHERE history.scope_key=request.key) AS watermark,
    existing.id AS deliveryId,existing.undone_at AS deliveryUndoneAt,existing.semantic_hash AS deliveryHash
    FROM (SELECT ?1 AS key) request
    LEFT JOIN focus_cost_usage_scopes s ON s.scope_key=request.key
    LEFT JOIN focus_cost_usage_batches b ON b.id=(SELECT newest.id FROM focus_cost_usage_batches newest
      WHERE newest.scope_key=request.key AND newest.undone_at IS NULL ORDER BY newest.delivered_at DESC LIMIT 1)
    LEFT JOIN focus_cost_usage_batches existing ON existing.scope_key=request.key AND existing.delivered_at=?2
  `).bind(key,deliveredAt).first<BatchRow & {revision:number;watermark:string|null;deliveryId:string|null;
    deliveryUndoneAt:string|null;deliveryHash:string|null}>();
}

export async function listFocusCostUsageImports(db:D1Database,before?:string) {
  const anchor = before && batchId.test(before) && await db.prepare(
    'SELECT id,created_at AS createdAt FROM focus_cost_usage_batches WHERE id=?').bind(before).first<{id:string;createdAt:string}>();
  const {results} = await db.prepare(`SELECT ${columns},(${current}) AS active FROM focus_cost_usage_batches b
    ${anchor ? 'WHERE (b.created_at,b.id)<(?,?)' : ''} ORDER BY b.created_at DESC,b.id DESC LIMIT ?
  `).bind(...(anchor ? [anchor.createdAt,anchor.id] : []),pageSize+1).all<BatchRow>();
  const items = results.slice(0,pageSize).map(asBatch);
  return {items,before:anchor ? anchor.id : null,next:results.length>pageSize ? items.at(-1)!.id : null};
}

export async function loadFocusCostUsageImport(db:D1Database,id:string) {
  if (!batchId.test(id)) return null;
  const result = await db.prepare(`SELECT ${columns},(${current}) AS active,b.source_hash AS sourceHash,
    CASE WHEN LENGTH(CAST(b.report AS BLOB))<=?2 THEN b.report END AS report
    FROM focus_cost_usage_batches b WHERE b.id=?1`).bind(id,reportLimit).first<BatchRow & {report:string|null;sourceHash:string}>();
  if (!result) return null;
  const {report,sourceHash,...batch} = result;
  const parsed:Partial<Report> | null = report===null ? null : JSON.parse(report);
  return {batch:asBatch(batch),sourceHash,totals:parsed?.totals ?? null,validation:parsed?.validation ?? null};
}

interface PreviewInput extends Actor {
  source: string;
  deliveredAt: string;
  applicability?: FocusCostUsageApplicability;
  now: string;
}
export async function createFocusCostUsagePreview(db:D1Database,key:string,input:PreviewInput) {
  const {source} = input;
  const horizon = utcInstant(input.now);
  const deliveredAt = utcInstant(input.deliveredAt);
  if (!horizon || !deliveredAt || deliveredAt>horizon) return {state:'delivery' as const};
  if (!input.actorId || !input.origin) return {state:'expired' as const};
  const applicability = readApplicability(input.applicability);
  if (!applicability) return {state:'applicability' as const};
  const parsed = parseFocusCostUsageCsv(source,applicability);
  if (parsed.state!=='ready') return parsed;
  const {dataset} = parsed;
  if (!archiveReport(dataset)) return {state:'limit' as const};
  const bytes = encoder.encode(source);
  const semantic = await semanticDigest(dataset);
  const previous = await scopeState(db,scopeKey(dataset.scope),deliveredAt);
  if (!previous) throw new Error('focus_cost_usage_scope_unavailable');
  if (previous.deliveryId) {
    if (previous.deliveryHash!==semantic) return {state:'conflict' as const};
    if (previous.deliveryUndoneAt) return {state:'undone' as const};
    return {state:'unchanged' as const,id:previous.deliveryId};
  }
  if (previous.watermark && deliveredAt<=previous.watermark) return {state:'older' as const};

  const {revision,watermark:_watermark,deliveryId:_id,deliveryHash:_hash,deliveryUndoneAt:_undo,...batch} = previous;
  const token = await encryptCredentials(key,context(input),{id:crypto.randomUUID(),source:bytes.toBase64(),
    deliveredAt,revision:String(revision),applicability:JSON.stringify(applicability),ruleRevision:dataset.validation.revision,
    expiresAt:new Date(Date.parse(horizon)+previewTtl).toISOString()});
  if (token.length+256>focusCostUsagePreviewFormLimit) return {state:'limit' as const};
  return {state:'ready' as const,preview:{token,scope:dataset.scope,deliveredAt,rowCount:dataset.rows.length,
    columnCount:dataset.headers.length,sourceBytes:bytes.length,csvSafe:dataset.csvSafe,...reportFor(dataset),
    previous:batch.id ? asBatch(batch) : null}};
}

type Confirmation = {state:'saved';id:string} | {state:'expired' | 'conflict' | 'older' | 'undone'};
interface ConfirmInput extends Actor {
  token: string;
  now: string;
}
export async function confirmFocusCostUsageImport(db:D1Database,key:string,input:ConfirmInput):Promise<Confirmation> {
  const {token} = input;
  const horizon = utcInstant(input.now);
  if (!horizon || !input.actorId || !input.origin || token.length>focusCostUsagePreviewFormLimit ||
    !/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(token)) return {state:'expired'};
  let draft:Record<string,string>;
  let source:string;
  let sourceBytes:number;
  try {
    draft = await decryptCredentials(key,context(input),token);
    const bytes = Uint8Array.fromBase64(draft.source ?? '');
    sourceBytes = bytes.length;
    if (!sourceBytes || sourceBytes>focusCostUsageLimits.bytes) return {state:'expired'};
    source = decoder.decode(bytes);
  } catch { return {state:'expired'}; }
  const {id,expiresAt,deliveredAt,ruleRevision} = draft;
  const version = Number(draft.revision);
  const expiry = utcInstant(expiresAt);
  const delivery = utcInstant(deliveredAt);
  const applicability = parseApplicability(draft.applicability);
  if (!id || !batchId.test(id) || !expiry || expiry<=horizon || !delivery || delivery>horizon ||
    ruleRevision!==focusCostUsageRuleRevision || !applicability ||
    !Number.isSafeInteger(version) || version<0 || String(version)!==draft.revision) return {state:'expired'};

  const parsed = parseFocusCostUsageCsv(source,applicability);
  if (parsed.state!=='ready') return {state:'expired'};
  const {dataset} = parsed;
  const report = archiveReport(dataset);
  if (!report) return {state:'expired'};
  const {scope} = dataset;
  const archiveKey = scopeKey(scope);
  const [sourceHash,semanticHash] = await Promise.all([digestToken(source),semanticDigest(dataset)]);
  // The insert and revision trigger share one atomic statement. Undone history
  // still vetoes a timestamp at or below the highest confirmed delivery.
  const {meta} = await db.prepare(`INSERT INTO focus_cost_usage_batches
    (id,scope_key,dataset_version,issuer,account_id,period_start,period_end,delivered_at,created_at,row_count,column_count,
      source_bytes,source_hash,semantic_hash,csv_safe,validation_revision,applicability,source_csv,report)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19
    WHERE COALESCE((SELECT revision FROM focus_cost_usage_scopes WHERE scope_key=?2),0)=?20
      AND NOT EXISTS (SELECT 1 FROM focus_cost_usage_batches WHERE scope_key=?2 AND delivered_at>=?8)
    ON CONFLICT(id) DO NOTHING
  `).bind(id,archiveKey,datasetVersion,scope.issuer,scope.accountId,scope.periodStart,scope.periodEnd,delivery,horizon,
    dataset.rows.length,dataset.headers.length,sourceBytes,sourceHash,semanticHash,Number(dataset.csvSafe),ruleRevision,
    JSON.stringify(applicability),source,report,version).run();
  if (meta.changes) return {state:'saved',id};

  const stored = await scopeState(db,archiveKey,delivery);
  if (!stored) throw new Error('focus_cost_usage_scope_unavailable');
  if (stored.deliveryId) {
    if (stored.deliveryHash!==semanticHash) return {state:'conflict'};
    return stored.deliveryUndoneAt ? {state:'undone'} : {state:'saved',id:stored.deliveryId};
  }
  if (stored.revision!==version) return {state:'conflict'};
  if (stored.watermark && delivery<=stored.watermark) return {state:'older'};
  return {state:'conflict'};
}

export async function undoFocusCostUsageImport(db:D1Database,id:string,now:string) {
  const horizon = utcInstant(now);
  if (!horizon || !batchId.test(id)) return false;
  const {meta} = await db.prepare(`UPDATE focus_cost_usage_batches SET undone_at=COALESCE(undone_at,?1),
    source_csv=NULL,report=NULL,applicability=NULL WHERE id=?2 AND created_at<=?1
  `).bind(horizon,id).run();
  return Boolean(meta.changes);
}

export async function loadFocusCostUsageSource(db:D1Database,id:string) {
  if (!batchId.test(id)) return {state:'stale' as const};
  // Select just the active revision and gate outbound bytes before reading large values into JS.
  const stored = await db.prepare(`SELECT ${columns},1 AS active,s.revision,b.scope_key AS scopeKey,b.source_hash AS sourceHash,
    b.semantic_hash AS semanticHash,b.validation_revision AS validationRevision,LENGTH(CAST(b.source_csv AS BLOB)) AS bytes,
    CASE WHEN LENGTH(CAST(b.source_csv AS BLOB)) BETWEEN 1 AND ?2 THEN hex(CAST(b.source_csv AS BLOB)) END AS rawSource,
    CASE WHEN LENGTH(CAST(b.applicability AS BLOB))<=?3 THEN b.applicability END AS applicability,
    CASE WHEN LENGTH(CAST(b.report AS BLOB))<=?4 THEN b.report END AS report
    FROM focus_cost_usage_batches b JOIN focus_cost_usage_scopes s ON s.scope_key=b.scope_key WHERE b.id=?1 AND ${current}
  `).bind(id,focusCostUsageLimits.bytes,applicabilityLimit,reportLimit).first<StoredSource>();
  if (!stored) return {state:'stale' as const};
  if (stored.bytes>focusCostUsageLimits.bytes) return {state:'limit' as const};
  const applicability = parseApplicability(stored.applicability);
  if (!stored.rawSource || !applicability || !stored.report || stored.bytes!==stored.sourceBytes ||
    stored.datasetVersion!==datasetVersion || stored.validationRevision!==focusCostUsageRuleRevision) return {state:'invalid' as const};
  let source:string;
  try { source = decoder.decode(Uint8Array.fromHex(stored.rawSource)); }
  catch { return {state:'invalid' as const}; }
  if (await digestToken(source)!==stored.sourceHash) return {state:'invalid' as const};
  const parsed = parseFocusCostUsageCsv(source,applicability);
  if (parsed.state!=='ready') return {state:'invalid' as const};
  const {dataset} = parsed;
  if (dataset.rows.length!==stored.rowCount || dataset.headers.length!==stored.columnCount ||
    scopeKey(dataset.scope)!==stored.scopeKey || scopeKey(stored)!==stored.scopeKey ||
    archiveReport(dataset)!==stored.report || Number(dataset.csvSafe)!==stored.csvSafe ||
    await semanticDigest(dataset)!==stored.semanticHash) return {state:'invalid' as const};

  // Hashing and validation yield to other requests. Check the scope revision again
  // so an intervening replacement or undo cannot release the superseded source.
  const revision = await db.prepare('SELECT revision FROM focus_cost_usage_scopes WHERE scope_key=?')
    .bind(stored.scopeKey).first<{revision:number}>();
  if (revision?.revision!==stored.revision) return {state:'stale' as const};
  return {state:'ready' as const,source,csvSafe:dataset.csvSafe,
    contentType:dataset.csvSafe ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8'};
}
