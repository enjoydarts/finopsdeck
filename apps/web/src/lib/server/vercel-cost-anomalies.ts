import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { historyDate, latestHistoryDate } from './history.ts';
import { vercelChargeDocs } from './vercel-billing-coverage.ts';
import { loadVercelCostEvidence, type VercelEvidence } from './vercel-cost-evidence.ts';

const dayMilliseconds = 86_400_000;

export interface VercelCostAnomalySeries {
  receiptState: 'comparable' | 'adjustment' | 'non_usage' | 'unclassified' | 'missing';
  reportedAmount: string | null;
  observedAt: string | null;
  readings: Array<{date:string;amount:string;observedAt:string}>;
  assessment: DailyCostAnomaly;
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
  {connectionId,date:requested}:{connectionId?:string;date?:string}={}):Promise<VercelCostAnomalyReport> {
  const date = vercelCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const base = {provider:'vercel',reportingTimeZone:'America/Los_Angeles',sourceRef:vercelChargeDocs,date} as const;
  const evidence = await loadVercelCostEvidence(db,vercelAnomalyWindow(date),now.toISOString(),connectionId,{includeChargeKind:true});
  const {state,connection} = evidence;
  if (state !== 'ready') return {...base,connection,state,series:[]};

  const series=await assessVercelCostEvidence(db,date,evidence);
  return {...base,connection,state:'assessed',series:[series]};
}

export async function assessVercelCostEvidence(db:D1Database,date:string,evidence:VercelEvidence):Promise<VercelCostAnomalySeries> {
  const readings:VercelCostAnomalySeries['readings'] = [];
  let receiptState:VercelCostAnomalySeries['receiptState'] = 'missing';
  let reportedAmount:string|null = null;
  let observedAt:string|null = null;
  for (const row of evidence.rows) {
    const kind = evidence.chargeKinds?.get(row.date) ?? 'unclassified';
    const eligible = kind==='usage' && !row.amount.startsWith('-');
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
