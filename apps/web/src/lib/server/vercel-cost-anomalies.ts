import { evaluateDailyCostAnomaly, minimumBaselineDays, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { historyDate, latestHistoryDate } from './history.ts';
import { vercelChargeDocs } from './vercel-billing-coverage.ts';
import { loadVercelProductBreakdownDays } from './vercel-cost-breakdown.ts';
import { loadVercelCostEvidence, type VercelEvidence } from './vercel-cost-evidence.ts';

const dayMilliseconds = 86_400_000;
const maxProductFindings = 5;

export interface VercelProductAnomalyReview {
  state: 'assessed' | 'unavailable' | 'too_many';
  usableDays: number;
  present: number;
  comparable: number;
  anomalous: number;
  findings: Array<{id:string;label:string;assessment:DailyCostAnomaly}>;
}

export interface VercelCostAnomalySeries {
  receiptState: 'comparable' | 'adjustment' | 'non_usage' | 'unclassified' | 'missing';
  reportedAmount: string | null;
  observedAt: string | null;
  readings: Array<{date:string;amount:string;observedAt:string}>;
  assessment: DailyCostAnomaly;
  products: VercelProductAnomalyReview;
}

export interface VercelCostAnomalyReport {
  provider: 'vercel';
  reportingTimeZone: 'America/Los_Angeles';
  date: string;
  sourceRef: string;
  state: 'no_connection' | 'ambiguous_scope' | 'too_many' | 'assessed';
  connection: {id:string;label:string} | null;
  series: VercelCostAnomalySeries[];
}

export function vercelCostAnomalyDate(value:unknown,now:Date):string|null {
  if (!Number.isFinite(now.getTime())) return null;
  const latest = latestHistoryDate('vercel',now.getTime());
  const date = value === undefined ? latest : value;
  // Keep native midnight resolution and the entire lookback within the Intl formatter's CE calendar.
  return historyDate(date) && date >= '0001-01-30' && date <= latest ? date : null;
}

export function vercelAnomalyWindow(date:string) {
  // Arithmetic on civil date labels includes all 28 preceding Pacific dates.
  // The evidence query checks both actual local midnights for each of them.
  const epoch = Date.parse(date);
  const start = new Date(epoch - 28 * dayMilliseconds).toISOString().slice(0,10);
  const end = new Date(epoch + dayMilliseconds).toISOString().slice(0,10);
  return {start,end};
}

export async function loadVercelCostAnomalies(db:D1Database,now:Date,
  {connectionId,date:requested,focusedProduct}:{connectionId?:string;date?:string;focusedProduct?:string}={}):Promise<VercelCostAnomalyReport> {
  const date = vercelCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const base = {provider:'vercel',reportingTimeZone:'America/Los_Angeles',sourceRef:vercelChargeDocs,date} as const;
  const evidence = await loadVercelCostEvidence(db,vercelAnomalyWindow(date),now.toISOString(),connectionId,{includeChargeKind:true});
  const {state,connection} = evidence;
  if (state !== 'ready') return {...base,connection,state,series:[]};

  const rows=evidence.rows.filter(row=>isComparable(evidence,row));
  const [series,detail]=await Promise.all([
    assessVercelCostEvidence(db,date,evidence),
    connection && rows.length
      ? loadVercelProductBreakdownDays(db,connection.id,evidence.billingAccountKey,rows,now.toISOString())
        .catch(()=>({state:'unavailable' as const}))
      : {state:'unavailable' as const}
  ]);
  return {...base,connection,state:'assessed',series:[{...series,products:assessProducts(series.assessment,detail,focusedProduct)}]};
}

function isComparable(evidence:VercelEvidence,row:VercelEvidence['rows'][number]) {
  return evidence.chargeKinds?.get(row.date)==='usage' && !row.amount.startsWith('-');
}

function assessProducts(account:DailyCostAnomaly,detail:Awaited<ReturnType<typeof loadVercelProductBreakdownDays>>,
  focusedProduct?:string):
VercelProductAnomalyReview {
  const empty={usableDays:0,present:0,comparable:0,anomalous:0,findings:[]};
  if (detail.state!=='ready') return {...empty,state:detail.state};
  const candidate=detail.days.find(day=>day.date===account.date);
  if (!candidate) return {...empty,state:'unavailable',usableDays:detail.days.length};
  const usableDays=detail.days.length-1;
  const present=candidate.products.length;
  if (usableDays<minimumBaselineDays) return {...empty,state:'assessed',usableDays,present};

  const days=detail.days.map(({date,products})=>({date,amounts:new Map(products.map(({id,amount})=>[id,amount]))}));
  const findings:VercelProductAnomalyReview['findings']=[];
  let comparable=0;
  for (const {id,label} of candidate.products) {
    // Omission implies zero only within a corroborated, usage-only product partition for that day.
    const samples=days.map(({date,amounts})=>({date,amount:amounts.get(id) ?? '0'}));
    const assessment=evaluateDailyCostAnomaly({date:account.date,currency:'USD',...account.thresholds,samples});
    if (assessment.kind==='unavailable') continue;
    comparable++;
    if (assessment.kind!=='normal') findings.push({id:'sku/'+encodeURIComponent(id),label,assessment});
  }
  findings.sort((a,b)=>{
    if (focusedProduct && (a.id===focusedProduct || b.id===focusedProduct)) return a.id===focusedProduct ? -1 : 1;
    const delta=subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    if (delta!=='0') return delta.startsWith('-') ? -1 : 1;
    return a.id<b.id ? -1 : a.id>b.id ? 1 : 0;
  });
  return {state:'assessed',usableDays,present,comparable,anomalous:findings.length,findings:findings.slice(0,maxProductFindings)};
}

export async function assessVercelCostEvidence(db:D1Database,date:string,evidence:VercelEvidence):Promise<Omit<VercelCostAnomalySeries,'products'>> {
  const readings:VercelCostAnomalySeries['readings'] = [];
  let receiptState:VercelCostAnomalySeries['receiptState'] = 'missing';
  let reportedAmount:string|null = null;
  let observedAt:string|null = null;
  for (const row of evidence.rows) {
    const kind = evidence.chargeKinds?.get(row.date) ?? 'unclassified';
    const eligible = isComparable(evidence,row);
    if (eligible) readings.push({date:row.date,amount:row.amount,observedAt:row.observedAt});
    if (row.date===date) {
      receiptState = kind==='usage' ? (eligible ? 'comparable' : 'unclassified') : kind;
      observedAt = row.observedAt;
      reportedAmount = row.amount;
    }
  }

  const [rule] = await loadCostAnomalyThresholds(db,['USD']);
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps} = rule ?? defaultCostAnomalyThresholds;
  const assessment = evaluateDailyCostAnomaly({date,currency:'USD',samples:readings,minimumAbsoluteIncrease,minimumRelativeIncreaseBps});
  if (receiptState==='adjustment') assessment.reason='excluded_adjustment';
  return {receiptState,reportedAmount,observedAt,readings,assessment};
}
