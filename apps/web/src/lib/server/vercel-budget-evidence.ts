import { pacificDay, previousPacificDay, utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { connectionLimit } from './connection-limit.ts';
import { dailyCostReportLimit } from './daily-cost-evidence.ts';
import { resolveVercelEvidenceReceipts, vercelChargeDays, vercelCostEvidenceCtes, vercelReceiptSnapshotCtes,
  type VercelEvidenceReceipt } from './vercel-cost-evidence.ts';

export interface VercelBudgetScope {
  connectionId:string; label:string; paused:boolean;
  periodStart:string; periodEnd:string; through:string; latestReceiptAt:string|null;
  available:boolean; proof:string;
  forecastTraining?:{billingAccountKey:string;observedDays:number;lastSourceRecordKey:string;lastObservedAt:string};
  assessment:{amount:string; observedAt:string; lastDay:{periodStart:string;periodEnd:string;amount:string}}|null;
}

export function vercelBudgetMonth(now:Date) {
  const through=previousPacificDay(now.toISOString()).periodEnd;
  const {periodStart,periodEnd}=utcCalendarMonth(through);
  return {periodStart:pacificDay(periodStart.slice(0,10)).periodStart,
    periodEnd:pacificDay(periodEnd.slice(0,10)).periodStart,through};
}

export function previousVercelBudgetMonth(now:Date) {
  const {periodStart}=vercelBudgetMonth(now);
  const previous=vercelBudgetMonth(new Date(Date.parse(periodStart)-1));
  return {...previous,through:previous.periodEnd};
}

// An empty month, an incomplete month and an overflow all have a usable comparison
// for guarded invalidation. Only verified amounts can create a positive assessment.
export function vercelBudgetProofCtes(connection:string,proof:string) {
  return vercelReceiptSnapshotCtes(connection,`json_extract(${proof},'$.days')`,"'9999-12-31T23:59:59.999Z'",false);
}

export function vercelBudgetProofCurrent(proof:string) {
  return `(json_array_length(${proof},'$.days') BETWEEN 0 AND 31
    AND json_extract(${proof},'$.connectionId')=(SELECT id FROM scope)
    AND json_extract(${proof},'$.total')=(SELECT total FROM stats)
    AND json_extract(${proof},'$.signature')=(SELECT signature FROM vercel_snapshot))`;
}

type Snapshot={connectionId:string;label:string;paused:number;proof:string|null};
type CompactReceipt=[
  number,string,string|null,string,string,string,string|null,string|null,string|null,string|null,number
];
const bulkReadBytes=2*1024*1024;

function unpackReceipts(value:string):VercelEvidenceReceipt[] {
  return (JSON.parse(value) as CompactReceipt[]).map(([
    own,version,date,chargeStart,chargeEnd,observedAt,payer,sourceKey,resource,amount,active
  ])=>({own,version,date,chargeStart,chargeEnd,observedAt,payer,sourceKey,resource,amount,active}));
}

const compactSnapshot=`${vercelCostEvidenceCtes('scope AS (SELECT 1 AS connections,?1 AS id)','?2','?3',false)},
  equivalent AS (
    SELECT own,version,date,chargeStart,chargeEnd,max(observedAt) AS observedAt,payer,sourceKey,resource,amount,active,
      min(receipt) AS receipt
    FROM receipts GROUP BY own,version,date,chargeStart,chargeEnd,payer,sourceKey,resource,amount,active
  ), vercel_snapshot AS (
    SELECT json_group_array(json_array(own,version,date,chargeStart,chargeEnd,observedAt,payer,sourceKey,resource,amount,active)
      ORDER BY date,observedAt DESC,receipt) AS signature FROM equivalent
  )`;

export async function loadVercelBudgetEvidence(db:D1Database,now:Date,connectionIds?:readonly string[],closedPeriodStart?:string):
Promise<Map<string,VercelBudgetScope>> {
  const scopes=new Map<string,VercelBudgetScope>();
  if (connectionIds && (connectionIds.length===0 || connectionIds.length>connectionLimit)) return scopes;
  const ids=connectionIds ? [...new Set(connectionIds)] :
    (await db.prepare(`SELECT id FROM connections WHERE provider_id=?1 ORDER BY id LIMIT ${connectionLimit+1}`)
      .bind('vercel').all<{id:string}>()).results.map(row=>row.id);
  if (ids.length===0 || ids.length>connectionLimit) return scopes;
  const month=closedPeriodStart===undefined ? vercelBudgetMonth(now) : previousVercelBudgetMonth(now);
  if (closedPeriodStart!==undefined && month.periodStart!==closedPeriodStart) return scopes;
  const days=vercelChargeDays({start:month.periodStart.slice(0,10),end:month.through.slice(0,10)});
  // Multi-connection views need assessed amounts only. Collapse equivalent peer confirmations and
  // allocate a fixed share of the transfer budget to each connection. A single guarded read keeps every raw receipt.
  const bulk=connectionIds===undefined || ids.length>1;
  const snapshot=bulk ? compactSnapshot : vercelReceiptSnapshotCtes('?1','?2','?3',false);
  const result=bulk ? `CASE WHEN stats.total<=${dailyCostReportLimit}
    AND octet_length(s.signature)<=(${bulkReadBytes}/?4)-512 THEN s.signature END`
    : "json_object('connectionId',c.id,'days',json(?2),'total',stats.total,'signature',json(s.signature))";
  const statement=db.prepare(`WITH ${snapshot}
    SELECT c.id AS connectionId,c.label,c.status='paused' AS paused,
      ${result} AS proof
    FROM connections c CROSS JOIN stats CROSS JOIN vercel_snapshot s WHERE c.id=?1 AND c.provider_id='vercel'`);
  const stamps=JSON.stringify(days);
  const statements=ids.map(id=>statement.bind(id,stamps,now.toISOString(),...(bulk ? [ids.length] : [])));
  const results=statements.length===1 ? [await statements[0]!.all<Snapshot>()] : await db.batch<Snapshot>(statements);
  for (const result of results) {
    const snapshot=result.results[0];
    if (!snapshot) continue;
    const {connectionId,label,paused,proof}=snapshot;
    const scope:VercelBudgetScope={connectionId,label,paused:!!paused,...month,proof:bulk ? '' : proof ?? '',
      available:false,latestReceiptAt:null,assessment:null};
    scopes.set(connectionId,scope);
    if (proof===null) continue;
    const {signature,total}:{signature:VercelEvidenceReceipt[];total:number}=bulk
      ? {signature:unpackReceipts(proof),total:0} : JSON.parse(proof);
    if (!signature.length || total>dailyCostReportLimit) continue;
    const evidence=await resolveVercelEvidenceReceipts(signature,{id:connectionId,label},false);
    const last=evidence.rows.at(-1);
    if (!last) continue;
    scope.available=true;
    const observedAt=evidence.rows.reduce((latest,row)=>latest>row.observedAt ? latest : row.observedAt,last.observedAt);
    scope.latestReceiptAt=observedAt;
    if (evidence.rows.length===days.length) {
      if (!bulk && evidence.billingAccountKey && evidence.rows.every(row=>!row.amount.startsWith('-'))) {
        scope.forecastTraining={billingAccountKey:evidence.billingAccountKey,observedDays:days.length,
          lastSourceRecordKey:last.sourceRecordKey,lastObservedAt:last.observedAt};
      }
      scope.assessment={amount:evidence.rows.reduce((sum,row)=>addDecimal(sum,row.amount),'0'),observedAt,
        lastDay:{periodStart:last.chargeStart,periodEnd:last.chargeEnd,amount:last.amount}};
    }
  }
  return scopes;
}
