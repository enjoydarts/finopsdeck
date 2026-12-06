import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { historyDate, latestHistoryDate } from './history.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';
import { moonshotAnomalyEligible, moonshotAnomalySnapshot } from './moonshot-cost-anomaly-tracking.ts';
import { loadMoonshotProductEvidenceDays } from './moonshot-product-receipts.ts';
import { moonshotProductPendingEligible } from './moonshot-product-incidents.ts';
import { loadMoonshotProductIncidentSnapshot } from './moonshot-product-incident-evidence.ts';

const reportingTimeZone = 'Asia/Shanghai';
const dayMs = 86_400_000;
const lookbackDays = 28;
const maxProductFindings = 5;

export interface MoonshotProductAnomalyReview {
  state: 'assessed' | 'unavailable' | 'too_many';
  sourceRef: string;
  usableDays: number;
  present: number;
  comparable: number;
  anomalous: number;
  findings: Array<{id:string;label:string;assessment:DailyCostAnomaly}>;
}

export interface MoonshotCostAnomalySeries {
  receiptState: 'comparable' | 'withdrawn' | 'conflicting' | 'missing';
  observedAt: string | null;
  readings: Array<{date:string;amount:string;observedAt:string}>;
  assessment: DailyCostAnomaly;
  products: MoonshotProductAnomalyReview;
}

export interface MoonshotCostAnomalyReport {
  provider: 'moonshot';
  reportingTimeZone: 'Asia/Shanghai';
  date: string;
  sourceRef: string | null;
  state: 'no_connection' | 'ambiguous_scope' | 'too_many' | 'unavailable' | 'assessed';
  connection: {id:string;label:string} | null;
  series: MoonshotCostAnomalySeries[];
}

export function moonshotCostAnomalyDate(value:unknown,now:Date):string|null {
  const latest = latestHistoryDate('moonshot',now.getTime());
  const date = value === undefined ? latest : value;
  return historyDate(date) && date >= '0000-01-29' && date <= latest ? date : null;
}

async function assess(db:D1Database,date:string,currency:string,readings:MoonshotCostAnomalySeries['readings']) {
  const [rule] = await loadCostAnomalyThresholds(db,[currency]);
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps} = rule ?? defaultCostAnomalyThresholds;
  return evaluateDailyCostAnomaly({date,currency,minimumAbsoluteIncrease,minimumRelativeIncreaseBps,samples:readings});
}

function assessProducts(account:DailyCostAnomaly,evidence:Awaited<ReturnType<typeof loadMoonshotProductEvidenceDays>>,
  focusedProduct?:string):
MoonshotProductAnomalyReview {
  const market = account.currency === 'CNY' ? 'com' : 'ai';
  const sourceRef = `https://platform.kimi.${market}/docs/admin-api/billing-product-bills`;
  const empty = {sourceRef,usableDays:0,present:0,comparable:0,anomalous:0,findings:[]};
  if (evidence.state!=='ready') return {...empty,state:evidence.state};
  const candidate = evidence.days.find(day=>day.date===account.date);
  if (!candidate) return {...empty,state:'unavailable',usableDays:evidence.days.length};

  const days = evidence.days.map(({date,products})=>({date,amounts:new Map(products.map(({id,amount})=>[id,amount]))}));
  const findings:MoonshotProductAnomalyReview['findings'] = [];
  let comparable = 0;
  for (const {id,label} of candidate.products) {
    // The validated nonnegative partition reconciles to the full organization bill.
    // An omitted product in that proof contributes zero. Unproven dates supply no sample.
    const samples = days.map(({date,amounts})=>({date,amount:amounts.get(id) ?? '0'}));
    const assessment = evaluateDailyCostAnomaly({date:account.date,currency:account.currency,...account.thresholds,samples});
    if (assessment.kind==='unavailable') continue;
    comparable++;
    if (assessment.kind!=='normal') findings.push({id,label,assessment});
  }
  findings.sort((a,b)=>{
    if (focusedProduct && (a.id===focusedProduct || b.id===focusedProduct)) return a.id===focusedProduct ? -1 : 1;
    const diff = subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return diff==='0' ? a.id.localeCompare(b.id) : diff.startsWith('-') ? -1 : 1;
  });
  return {state:'assessed',sourceRef,usableDays:days.length-1,present:candidate.products.length,comparable,
    anomalous:findings.length,findings:findings.slice(0,maxProductFindings)};
}

export function loadMoonshotCostAnomalyEvidence(db:D1Database,{observedThrough,date,connectionId}:
  {observedThrough:string;date:string;connectionId?:string}) {
  const epoch = Date.parse(date);
  // These values are Shanghai calendar labels. The evidence loader verifies their native charge boundaries.
  const start = new Date(epoch - lookbackDays * dayMs).toISOString().slice(0,10);
  const end = new Date(epoch + dayMs).toISOString().slice(0,10);
  return loadMoonshotCostEvidence(db,{connectionId,start,end,candidateDate:date,observedThrough});
}

export async function loadMoonshotCostAnomalies(db:D1Database,now = new Date(),
  {connectionId,date:requested,focusedProduct}: {connectionId?:string;date?:string;focusedProduct?:string} = {}):
Promise<MoonshotCostAnomalyReport> {
  const date = moonshotCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const evidence = await loadMoonshotCostAnomalyEvidence(db,{observedThrough:now.toISOString(),date,connectionId});
  const report = {provider:'moonshot',date,reportingTimeZone,connection:evidence.connection} as const;
  if (evidence.state !== 'ready') return {...report,state:evidence.state,sourceRef:null,series:[]};
  const currency = evidence.currencies[0];
  if (!evidence.connection || (currency !== 'USD' && currency !== 'CNY')) {
    return {...report,state:'unavailable',sourceRef:null,series:[]};
  }

  const candidate = evidence.candidate ?? {receiptState:'missing',observedAt:null} as const;
  const readings = evidence.rows.map(({date,amount,observedAt})=>({date,amount,observedAt}));
  const [assessment,productEvidence] = await Promise.all([
    assess(db,date,currency,readings),
    loadMoonshotProductEvidenceDays(db,evidence.connection.id,evidence.rows,now.toISOString())
  ]);
  const sourceRef = currency === 'CNY'
    ? 'https://platform.kimi.com/docs/admin-api/billing-daily-bills'
    : 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills';
  return {...report,state:'assessed',sourceRef,series:[{...candidate,readings,assessment,
    products:assessProducts(assessment,productEvidence,focusedProduct)}]};
}

export async function loadMoonshotCostIncidentAssessment(db:D1Database,pending:CostAnomalyPending,now:Date):
Promise<{account:DailyCostAnomaly;proof:string;previousComparableAmount:string|null;
  monitorProducts:boolean;productProof:string|null;products:Awaited<ReturnType<typeof loadMoonshotProductIncidentSnapshot>>['evidence']}|null> {
  const {date,currency,observedThrough} = pending;
  const cutoff = now.toISOString();
  if (pending.provider !== 'moonshot' || date !== moonshotDailyPeriod(cutoff).reportedDate ||
      observedThrough > cutoff || !pending.reportedCost) return null;
  const result = await db.prepare(`SELECT ${moonshotAnomalySnapshot} AS proof,
      ${moonshotProductPendingEligible} AS monitorProducts
    FROM cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id
    WHERE p.connection_id=? AND p.metric_id=? AND p.currency=? AND p.pending_day=? AND p.pending_token=?
      AND p.pending_generation=? AND p.pending_at=? AND p.pending_billing_account_key=?
      AND p.pending_source_record_key=? AND p.pending_reported_cost=? AND ${moonshotAnomalyEligible}`)
    .bind(pending.connectionId,pending.metricId,currency,date,pending.token,pending.generation,observedThrough,
      pending.billingAccountKey,pending.sourceRecordKey,pending.reportedCost).first<{proof:string|null;monitorProducts:number}>();
  if (!result?.proof) return null;
  const bills: Array<[string,string,string|null,number|null]> = JSON.parse(result.proof);
  const readings = bills.flatMap(([date,observedAt,amount,active]) => active && amount!==null ? [{date,amount,observedAt}] : []);
  const [account,snapshot] = await Promise.all([
    assess(db,date,currency,readings),
    result.monitorProducts && pending.billingAccountKey ? loadMoonshotProductIncidentSnapshot(db,pending.connectionId,
      pending.billingAccountKey,currency,date,cutoff,observedThrough) : null
  ]);
  if (account.kind==='unavailable' && !snapshot) return null;
  const previous = new Date(Date.parse(date)-dayMs).toISOString().slice(0,10);
  return {account,products:snapshot?.evidence ?? null,productProof:snapshot?.proof ?? null,monitorProducts:Boolean(result.monitorProducts),proof:result.proof,
    previousComparableAmount:readings.find(row=>row.date===previous)?.amount ?? null};
}
