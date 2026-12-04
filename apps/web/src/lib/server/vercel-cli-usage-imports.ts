import {decryptCredentials,digestToken,encryptCredentials,isToken} from '../../../../../packages/core/src/security.ts';
import {parseVercelCliUsage,type VercelUsageReport} from './vercel-cli-usage-format.ts';

const previewLifetime = 15 * 60_000;
const historySize = 20;
const pageSize = 50;
const maxReportBytes = 256 * 1024;
// The confirmation contains the source string encoded as authenticated, base64url JSON.
export const vercelPreviewFormLimit = 384 * 1024;
const encoder = new TextEncoder();
const scopePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,126}(?![\s\S])/;
const tokenPattern = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+(?![\s\S])/;

type Service = VercelUsageReport['services'][number];
export type VercelUsageView = 'services'|'breakdown'|'group';
type DisplayRow = {group:string|null;groupTotal:string|null;service:Service|null};
export type VercelUsageDisplay = Pick<VercelUsageReport,'from'|'to'|'context'|'costUnit'|'totalCost'|'creditBalance'> & {
  breakdownPeriod:NonNullable<VercelUsageReport['breakdown']>['period']|null;
  groupDimension:NonNullable<VercelUsageReport['groupBy']>['dimension']|null;
  view:VercelUsageView;
  rows:DisplayRow[];
  page:number;
  pageCount:number;
  chart:{name:string;value:string}[];
};
export interface VercelUsageBatch {
  id:string;scope:string;context:string|null;from:string;to:string;costUnit:VercelUsageReport['costUnit'];
  totalCost:string|null;savedAt:string;undoneAt:string|null;rowCount:number;
}

const columns = `id,scope_id AS scope,context_name AS context,period_start AS "from",period_end AS "to",cost_unit AS costUnit,
  gross_cost AS totalCost,saved_at AS savedAt,undone_at AS undoneAt,row_count AS rowCount`;

function localDisplay(dataset:VercelUsageReport,wantedView:VercelUsageView,requestedPage:number):VercelUsageDisplay {
  const {services,breakdown,groupBy,...heading} = dataset;
  let view = wantedView;
  if ((view === 'breakdown' && !breakdown) || (view === 'group' && !groupBy)) view = 'services';
  const detail = view === 'breakdown' ? breakdown?.data : view === 'group' ? groupBy?.data : undefined;
  const rows:DisplayRow[] = detail ? detail.flatMap<DisplayRow>(({name,totalCost,services}) => services.length
    ? services.map(service=>({group:name,groupTotal:totalCost,service}))
    : [{group:name,groupTotal:totalCost,service:null}]) : services.map(service=>({group:null,groupTotal:null,service}));
  const pageCount = Math.max(1,Math.ceil(rows.length / pageSize));
  const page = Math.min(pageCount,Number.isSafeInteger(requestedPage) ? Math.max(1,requestedPage) : 1);
  return {...heading,view,breakdownPeriod:breakdown?.period ?? null,groupDimension:groupBy?.dimension ?? null,
    rows:rows.slice((page-1)*pageSize,page*pageSize),page,pageCount,
    chart:view === 'breakdown' && detail ? detail.map(({name,totalCost})=>({name,value:totalCost})) : []};
}

const sessionContext = async (origin:string,session:string) => 'vercel-cli-usage:v1:' + origin + ':' + await digestToken(session);
const existing = (db:D1Database,scope:string,hash:string) => db.prepare(`SELECT id,undone_at AS undoneAt FROM vercel_usage_batches
  WHERE scope_id=? AND source_hash=?`).bind(scope,hash).first<{id:string;undoneAt:string|null}>();

function archive(source:string) {
  const parsed = parseVercelCliUsage(source);
  if (parsed.state !== 'ready') return parsed;
  const {dataset} = parsed;
  const report = JSON.stringify(dataset);
  if (encoder.encode(report).byteLength > maxReportBytes) return {state:'limit' as const};
  const groups = dataset.breakdown?.data ?? dataset.groupBy?.data ?? [];
  const rowCount = dataset.services.length + groups.reduce((sum,item)=>sum+item.services.length+1,0);
  return {state:'ready' as const,dataset,report,rowCount};
}

export async function listVercelUsage(db:D1Database,before?:string) {
  const anchor = before && await db.prepare('SELECT id,saved_at AS savedAt FROM vercel_usage_batches WHERE id=?')
    .bind(before).first<{id:string;savedAt:string}>();
  const {results} = await db.prepare(`SELECT ${columns} FROM vercel_usage_batches
    ${anchor ? 'WHERE (saved_at,id)<(?,?)' : ''} ORDER BY saved_at DESC,id DESC LIMIT ?`)
    .bind(...(anchor ? [anchor.savedAt,anchor.id] : []),historySize+1).all<VercelUsageBatch>();
  const rows = results.slice(0,historySize);
  return {rows,before:anchor ? anchor.id : null,next:results.length > historySize ? rows.at(-1)!.id : null};
}

export async function loadVercelUsage(db:D1Database,id:string,view:VercelUsageView,page:number) {
  const row = await db.prepare(`SELECT ${columns},report FROM vercel_usage_batches WHERE id=?`)
    .bind(id).first<VercelUsageBatch & {report:string|null}>();
  if (!row) return null;
  const {report,...batch} = row;
  return {batch,report:report === null ? null : localDisplay(JSON.parse(report) as VercelUsageReport,view,page)};
}

export async function loadVercelUsageSource(db:D1Database,id:string) {
  const row = await db.prepare('SELECT source FROM vercel_usage_batches WHERE id=? AND undone_at IS NULL')
    .bind(id).first<{source:string}>();
  return row?.source ?? null;
}

export async function createVercelUsagePreview(db:D1Database,key:string,origin:string,session:unknown,scope:string,
  source:string,now:string) {
  if (!scopePattern.test(scope)) return {state:'scope' as const};
  if (!isToken(session)) return {state:'expired' as const};
  const stored = archive(source);
  if (stored.state !== 'ready') return stored;
  const {dataset,report,rowCount} = stored;
  const prior = await existing(db,scope,await digestToken(report));
  if (prior) return {state:prior.undoneAt ? 'undone' as const : 'unchanged' as const};
  const time = Date.parse(now);
  if (!Number.isFinite(time)) return {state:'expired' as const};
  const token = await encryptCredentials(key,await sessionContext(origin,session),{
    id:crypto.randomUUID(),expiresAt:new Date(time+previewLifetime).toISOString(),scope,source
  });
  if (token.length+256 > vercelPreviewFormLimit) return {state:'limit' as const};
  return {state:'ready' as const,preview:{token,scope,report:localDisplay(dataset,'services',1),rowCount}};
}

type Confirmation = {state:'saved';id:string} | {state:'expired'|'unchanged'|'undone'};

export async function confirmVercelUsage(db:D1Database,key:string,origin:string,session:unknown,token:string,
  now:string):Promise<Confirmation> {
  if (!isToken(session) || token.length > vercelPreviewFormLimit || !tokenPattern.test(token)) return {state:'expired'};
  let draft:Record<string,string>;
  try {
    draft = await decryptCredentials(key,await sessionContext(origin,session),token);
  } catch {
    return {state:'expired'};
  }
  const {id,scope,source,expiresAt} = draft;
  const time = Date.parse(now);
  if (!id || !scope || !scopePattern.test(scope) || !source || !expiresAt || !(time < Date.parse(expiresAt))) {
    return {state:'expired'};
  }
  const stored = archive(source);
  if (stored.state !== 'ready') return {state:'expired'};
  const {dataset,report,rowCount} = stored;
  const hash = await digestToken(report);
  const {meta} = await db.prepare(`INSERT INTO vercel_usage_batches
    (id,scope_id,context_name,period_start,period_end,cost_unit,gross_cost,row_count,saved_at,source_hash,source,report)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_id,source_hash) DO NOTHING`)
    .bind(id,scope,dataset.context,dataset.from,dataset.to,dataset.costUnit,dataset.totalCost,rowCount,
      new Date(time).toISOString(),hash,source,report).run();
  if (meta.changes) return {state:'saved',id};
  const prior = await existing(db,scope,hash);
  if (!prior) throw new Error('vercel_usage_receipt_unavailable');
  if (prior.undoneAt) return {state:'undone'};
  return prior.id === id ? {state:'saved',id} : {state:'unchanged'};
}

export async function undoVercelUsage(db:D1Database,id:string,now:string) {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) return false;
  const timestamp = new Date(time).toISOString();
  const {meta} = await db.prepare(`UPDATE vercel_usage_batches SET undone_at=?1,context_name=NULL,gross_cost=NULL,
    source=NULL,report=NULL WHERE id=?2 AND saved_at<=?1 AND undone_at IS NULL`).bind(timestamp,id).run();
  return !!meta.changes || (await db.prepare('SELECT 1 FROM vercel_usage_batches WHERE id=? AND undone_at<=?')
    .bind(id,timestamp).first()) !== null;
}
