import { z } from 'zod';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { isOpenAiCostGrouping, openAiCostBreakdownRange, type OpenAiCostBreakdown, type OpenAiCostGrouping } from '../../../../../packages/providers/openai/cost-breakdown.ts';
import type { SavedCostReconciliation } from './openai-saved-cost-reconciliation.ts';

export type OpenAiCostArchiveSummary = {
  id:string; from:string; to:string; grouping:OpenAiCostGrouping; readAt:string; matchedCount:number;
};
export type OpenAiCostArchive = {
  summary:OpenAiCostArchiveSummary; report:OpenAiCostBreakdown;
  savedReconciliation:Extract<SavedCostReconciliation,{state:'ready'}>;
};
type SaveResult = {state:'saved';archiveId:string} | {state:'no_match'|'unavailable'|'too_large'};

const maxBytes = 128 * 1024;
const dayMilliseconds = 86_400_000;
const amount = z.string().max(512).regex(/^-?\d+(?:\.\d+)?$/);
const label = z.string().max(512).regex(/^[^\x00-\x1f\x7f]+$/).refine(s=>s.trim().length>0);
const quantityUnit = z.enum(['tokens','1000_tokens','duration_seconds','duration_minutes','duration_hours','gibibyte_hours','images','characters']);
const group = z.strictObject({name:label.nullable(),amount,quantity:amount.nullable(),quantityUnit:quantityUnit.nullable(),
  model:label.optional(),tokenType:label.optional()}).refine(row=>(row.quantity===null)===(row.quantityUnit===null));
const instant = (value:string)=>Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const partitions = z.array(z.strictObject({
  day:z.string(),currency:z.string().regex(/^[A-Z]{3}$/),total:amount,groupedTotal:amount,
  groups:z.array(group).min(1).max(512),savedTotal:amount,savedObservedAt:z.string().refine(instant)
})).min(1).max(496);

const columns = `a.id, a.from_day AS "from", a.to_day AS "to", a.grouping, a.read_at AS readAt,
  a.matched_count AS matchedCount`;
const activeArchives = `FROM openai_cost_breakdown_archives a
  JOIN connections c ON c.id=a.connection_id AND c.generation=a.generation
  JOIN credentials k ON k.connection_id=c.id
  WHERE c.id=?1 AND c.provider_id='openai' AND c.status<>'paused'`;

function validGroup(grouping:OpenAiCostGrouping,row:z.infer<typeof group>) {
  if ((row.model!==undefined || row.tokenType!==undefined) && (grouping!=='line_item' || row.name===null)) return false;
  if (row.quantity!==null && grouping!=='line_item') return false;
  if (grouping==='api_source') return row.name==='agents_api' || row.name==='unlabeled';
  if (grouping==='completion_window') return row.name==='2h' || row.name==='8h' || row.name==='unlabeled';
  return true;
}

export async function listOpenAiCostArchives(db:D1Database,connectionId:string):Promise<OpenAiCostArchiveSummary[]> {
  const {results} = await db.prepare(`SELECT ${columns} ${activeArchives}
    ORDER BY a.read_at DESC,a.rowid DESC LIMIT 8`).bind(connectionId).all<OpenAiCostArchiveSummary>();
  return results;
}

// Persist the immutable group rows and their ledger receipt. Reconstruct empty UTC days and
// derived match flags from the original range so they cannot acquire new ledger data on reopen.
function decode(summary:OpenAiCostArchiveSummary,raw:unknown):OpenAiCostArchive|null {
  const {from,to,grouping,readAt,matchedCount} = summary;
  if (!isOpenAiCostGrouping(grouping) || !instant(readAt) || !openAiCostBreakdownRange(from,to,new Date(readAt))) return null;
  const parsed = partitions.safeParse(raw);
  if (!parsed.success || parsed.data.length!==matchedCount) return null;
  const days:OpenAiCostBreakdown['days'] = [];
  for (let t=Date.parse(from);t<=Date.parse(to);t+=dayMilliseconds) {
    days.push({day:new Date(t).toISOString().slice(0,10),currencies:[]});
  }
  const byDay = new Map(days.map(day=>[day.day,day]));
  const savedReconciliation:OpenAiCostArchive['savedReconciliation'] = {state:'ready',rows:[]};
  let groupCount = 0;
  for (const {day,currency,total,groupedTotal,groups,savedTotal,savedObservedAt} of parsed.data) {
    const target = byDay.get(day);
    groupCount += groups.length;
    if (!target || target.currencies.length>=16 || target.currencies.some(r=>r.currency===currency) ||
        groupCount>512 || new Set(groups.map(g=>g.name)).size!==groups.length || groups.some(g=>!validGroup(grouping,g)) ||
        Date.parse(savedObservedAt)<Date.parse(day)+dayMilliseconds || savedObservedAt>readAt ||
        subtractDecimal(total,savedTotal)!=='0' || subtractDecimal(total,groupedTotal)!=='0' ||
        subtractDecimal(total,groups.reduce((sum,g)=>addDecimal(sum,g.amount),'0'))!=='0') return null;
    target.currencies.push({currency,total,groupedTotal,groups,difference:'0',status:'matched'});
    savedReconciliation.rows.push({day,currency,liveTotal:total,savedTotal,savedObservedAt,difference:'0',status:'matched'});
  }
  return {summary,report:{from,to,grouping,readAt,days,breakdownError:null},savedReconciliation};
}

type ArchiveRow = OpenAiCostArchiveSummary & {snapshot:string};

function decodeRow(row:ArchiveRow|null|undefined):OpenAiCostArchive|null {
  if (!row) return null;
  const {snapshot,...summary} = row;
  try {
    return decode(summary,JSON.parse(snapshot));
  } catch {
    return null;
  }
}

export async function readOpenAiCostArchive(db:D1Database,connectionId:string,archiveId:string):Promise<OpenAiCostArchive|null> {
  const row = await db.prepare(`SELECT ${columns},a.snapshot ${activeArchives} AND a.id=?2
    AND length(CAST(a.snapshot AS BLOB))<=?3`)
    .bind(connectionId,archiveId,maxBytes).first<ArchiveRow>();
  return decodeRow(row);
}

export async function readOpenAiComparisonArchives(db:D1Database,connectionId:string,currentId:string,previousId?:string) {
  if (previousId === undefined) {
    const current = await readOpenAiCostArchive(db,connectionId,currentId);
    return current && {previous:current,current};
  }
  if (currentId === previousId) return null;
  // Both IDs must pass the same connection and generation guard in one SQLite snapshot.
  const {results} = await db.prepare(`SELECT ${columns},a.snapshot ${activeArchives} AND a.id IN (?2,?3)
    AND length(CAST(a.snapshot AS BLOB))<=?4`)
    .bind(connectionId,currentId,previousId,maxBytes).all<ArchiveRow>();
  if (results.length !== 2) return null;
  const current = decodeRow(results.find(row=>row.id === currentId));
  const previous = decodeRow(results.find(row=>row.id === previousId));
  return current && previous && {previous,current};
}

export async function saveOpenAiCostArchive(db:D1Database,connectionId:string,guard:{generation:number;encrypted:string},
  report:OpenAiCostBreakdown,savedReconciliation:SavedCostReconciliation):Promise<SaveResult> {
  if (savedReconciliation.state!=='ready') return {state:'unavailable'};
  if (report.breakdownError) return {state:'no_match'};
  const {from,to,readAt,grouping} = report;
  const receipts = new Map(savedReconciliation.rows.map(row=>[row.day+':'+row.currency,row]));
  const rows = report.days.flatMap(({day,currencies})=>currencies.flatMap(({status,currency,total,groupedTotal,difference,groups})=>{
    const receipt = receipts.get(day+':'+currency);
    if (status!=='matched' || difference!=='0' || receipt?.status!=='matched' ||
        receipt.difference!=='0' || receipt.liveTotal!==total) return [];
    return [{day,currency,total,groupedTotal,groups,savedTotal:receipt.savedTotal,savedObservedAt:receipt.savedObservedAt}];
  }));
  if (!rows.length) return {state:'no_match'};

  const id = crypto.randomUUID();
  const summary = {id,from,to,readAt,grouping,matchedCount:rows.length};
  const snapshot = JSON.stringify(rows);
  if (new TextEncoder().encode(snapshot).length>maxBytes) return {state:'too_large'};
  try {
    if (!decode(summary,rows)) return {state:'unavailable'};
    const [, , lookup] = await db.batch<{id:string}>([
      db.prepare(`INSERT INTO openai_cost_breakdown_archives
        (id,connection_id,generation,grouping,from_day,to_day,read_at,matched_count,snapshot)
        SELECT ?,c.id,c.generation,?,?,?,?,?,? FROM connections c JOIN credentials k ON k.connection_id=c.id
        WHERE c.id=? AND c.provider_id='openai' AND c.status<>'paused' AND c.generation=? AND k.encrypted=?
        ON CONFLICT(connection_id,generation,grouping,read_at,from_day,to_day) DO NOTHING`)
        .bind(id,grouping,from,to,readAt,rows.length,snapshot,connectionId,guard.generation,guard.encrypted),
      // Only the operation that actually inserted its UUID may prune this grouping.
      db.prepare(`DELETE FROM openai_cost_breakdown_archives
        WHERE EXISTS (SELECT 1 FROM openai_cost_breakdown_archives WHERE id=?1) AND id IN (
          SELECT id FROM openai_cost_breakdown_archives WHERE connection_id=?2 AND grouping=?3
          ORDER BY read_at DESC,rowid DESC LIMIT -1 OFFSET 2)`).bind(id,connectionId,grouping),
      db.prepare(`SELECT a.id ${activeArchives} AND c.generation=?2 AND k.encrypted=?3 AND a.grouping=?4
        AND a.read_at=?5 AND a.from_day=?6 AND a.to_day=?7 AND a.snapshot=?8`)
        .bind(connectionId,guard.generation,guard.encrypted,grouping,readAt,from,to,snapshot)
    ]);
    const archiveId = lookup?.results[0]?.id;
    return archiveId ? {state:'saved',archiveId} : {state:'unavailable'};
  } catch {
    return {state:'unavailable'};
  }
}
