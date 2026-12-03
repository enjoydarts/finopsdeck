import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { historyDate, latestHistoryDate } from './history.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';

const reportingTimeZone = 'Asia/Shanghai';
const dayMs = 86_400_000;
const lookbackDays = 28;

export interface MoonshotCostAnomalySeries {
  receiptState: 'comparable' | 'withdrawn' | 'conflicting' | 'missing';
  observedAt: string | null;
  readings: Array<{date:string;amount:string;observedAt:string}>;
  assessment: DailyCostAnomaly;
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

export async function loadMoonshotCostAnomalies(db:D1Database,now = new Date(),
  {connectionId,date:requested}: {connectionId?:string;date?:string} = {}):Promise<MoonshotCostAnomalyReport> {
  const date = moonshotCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const epoch = Date.parse(date);
  // These values are Shanghai calendar labels. The evidence loader verifies their native charge boundaries.
  const start = new Date(epoch - lookbackDays * dayMs).toISOString().slice(0,10);
  const end = new Date(epoch + dayMs).toISOString().slice(0,10);
  const evidence = await loadMoonshotCostEvidence(db,{connectionId,start,end,candidateDate:date,observedThrough:now.toISOString()});
  const report = {provider:'moonshot',date,reportingTimeZone,connection:evidence.connection} as const;
  if (evidence.state !== 'ready') return {...report,state:evidence.state,sourceRef:null,series:[]};
  const currency = evidence.currencies[0];
  if (currency !== 'USD' && currency !== 'CNY') return {...report,state:'unavailable',sourceRef:null,series:[]};

  const [rule] = await loadCostAnomalyThresholds(db,[currency]);
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps} = rule ?? defaultCostAnomalyThresholds;
  const readings = evidence.rows.map(({date,amount,observedAt})=>({date,amount,observedAt}));
  const assessment = evaluateDailyCostAnomaly({date,currency,minimumAbsoluteIncrease,minimumRelativeIncreaseBps,samples:readings});
  const sourceRef = currency === 'CNY'
    ? 'https://platform.kimi.com/docs/admin-api/billing-daily-bills'
    : 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills';
  const candidate = evidence.candidate ?? {receiptState:'missing',observedAt:null} as const;
  return {...report,state:'assessed',sourceRef,series:[{...candidate,readings,assessment}]};
}
