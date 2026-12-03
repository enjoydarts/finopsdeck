import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { historyDate,latestHistoryDate } from './history.ts';
import {
  isOpenRouterLedgerAmount,loadOpenRouterActivityBreakdowns,openRouterActivityMetric,openRouterActivitySourceRef,
  openRouterDayJoins,openRouterMatchedAmount
} from './openrouter-activity-evidence.ts';

const dayMs = 86_400_000;
const lookbackDays = 28;
const currency = 'USD';
const maxBreakdownBytes = 64 * 1024;
const maxCandidates = 32;
const maxFindings = 5;

interface LedgerDay {
  accountCount: number;
  connectionId: string | null;
  label: string | null;
  date: string;
  chargeEnd: string;
  ledgerObservedAt: string | null;
  receiptAt: string | null;
  receiptAmount: string | null;
  matchedAmount: string | null;
  withdrawnAt: string | null;
  minimumAbsoluteIncrease: string | null;
  minimumRelativeIncreaseBps: number | null;
}
interface Reading { date:string; currency:string; amount:string; observedAt:string }
interface ActivityGroup { id:string; label:string; amount:string }
export interface OpenRouterAnomalyGroupReport {
  present: number;
  comparable: number;
  anomalous: number;
  findings: Array<{id:string;label:string;assessment:DailyCostAnomaly}>;
}
export interface OpenRouterCostAnomalySeries {
  receiptState: 'comparable' | 'adjustment' | 'withdrawn' | 'unverified' | 'missing';
  observedAt: string | null;
  assessment: DailyCostAnomaly;
  details: {
    state: 'ready' | 'unavailable' | 'not_applicable';
    providers: OpenRouterAnomalyGroupReport | null;
    models: OpenRouterAnomalyGroupReport | null;
  };
}
export interface OpenRouterCostAnomalyReport {
  provider: 'openrouter';
  date: string;
  sourceRef: string;
  state: 'no_connection' | 'ambiguous_scope' | 'assessed';
  connection: {id:string;label:string} | null;
  series: OpenRouterCostAnomalySeries[];
}

export function openRouterCostAnomalyDate(value:unknown,now:Date):string|null {
  const latest = latestHistoryDate('openrouter',now.getTime());
  const date = value === undefined ? latest : value;
  return historyDate(date) && date >= '0000-01-29' && date <= latest ? date : null;
}

function readDay(row:LedgerDay, cutoff:string):{state:OpenRouterCostAnomalySeries['receiptState'];reading:Reading|null;observedAt:string|null} {
  const observedAt = row.receiptAt;
  if (observedAt === null) {
    return {state:row.ledgerObservedAt === null && row.withdrawnAt === null ? 'missing' : 'unverified',reading:null,observedAt:null};
  }
  if (observedAt < row.chargeEnd || observedAt > cutoff || !isOpenRouterLedgerAmount('0',observedAt)) {
    return {state:'unverified',reading:null,observedAt:null};
  }
  if (row.receiptAmount === null && row.withdrawnAt === observedAt) return {state:'withdrawn',reading:null,observedAt};
  const amount = row.matchedAmount;
  if (amount === null || !isOpenRouterLedgerAmount(amount,observedAt)) return {state:'unverified',reading:null,observedAt};
  return {state:amount.startsWith('-') ? 'adjustment' : 'comparable',
    reading:{date:row.date,currency,amount,observedAt},observedAt};
}

function summarizeGroups(
  assessment:DailyCostAnomaly,readings:readonly Reading[],rows:ActivityGroup[][]|null
):OpenRouterAnomalyGroupReport|null {
  const candidates = rows?.at(-1);
  if (!rows || !candidates || candidates.length > maxCandidates) return null;
  const byDay = rows.map(day=>new Map(day.map(group=>[group.id,group.amount])));
  const comparable:OpenRouterAnomalyGroupReport['findings'] = [];
  for (const {id,label} of candidates) {
    const samples = readings.map(({date},index)=>({date,amount:byDay[index]?.get(id) ?? null}));
    // An absent group has no measured value, even when the day total is complete.
    if (samples.some(({amount})=>amount === null || amount.startsWith('-'))) continue;
    const result = evaluateDailyCostAnomaly({date:assessment.date,currency,...assessment.thresholds,samples});
    if (result.kind !== 'unavailable') comparable.push({id,label,assessment:result});
  }
  const findings = comparable.filter(row=>row.assessment.kind !== 'normal').sort((a,b)=>{
    const difference = subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return difference === '0' ? a.id.localeCompare(b.id) : difference.startsWith('-') ? -1 : 1;
  });
  return {present:candidates.length,comparable:comparable.length,anomalous:findings.length,findings:findings.slice(0,maxFindings)};
}

async function loadDetails(db:D1Database,connectionId:string,assessment:DailyCostAnomaly,readings:readonly Reading[])
:Promise<OpenRouterCostAnomalySeries['details']> {
  if (assessment.kind === 'unavailable') return {state:'not_applicable',providers:null,models:null};
  // Match the original receipt for each already-verified account reading. A concurrent revision can withhold detail.
  const details = await loadOpenRouterActivityBreakdowns(db,connectionId,readings,maxBreakdownBytes);
  const providers = summarizeGroups(assessment,readings,details.providers);
  const models = summarizeGroups(assessment,readings,details.models);
  return {state:providers || models ? 'ready' : 'unavailable',providers,models};
}

async function loadAccountDays(db:D1Database,date:string,connectionId:string|undefined,cutoff:string,scheduled=false) {
  const start = new Date(Date.parse(date) - lookbackDays * dayMs).toISOString().slice(0,10);
  const accountFilter = connectionId === undefined ? '?1 IS NULL' : 'id=?1';
  // The report joins at most 29 dates to the current receipts and exact ledger keys in one SQLite snapshot.
  return db.prepare(`
    WITH RECURSIVE accounts AS (SELECT id,label FROM connections WHERE provider_id='openrouter'
      AND ${accountFilter} LIMIT 2),
    scope AS (SELECT COUNT(*) AS count,MIN(id) AS id FROM accounts),
    days(date) AS (SELECT ?2 UNION ALL SELECT date(date,'+1 day') FROM days WHERE date<?3)
    SELECT s.count AS accountCount,a.id AS connectionId,a.label,d.date,date(d.date,'+1 day') || 'T00:00:00.000Z' AS chargeEnd,
      m.observed_at AS ledgerObservedAt,r.observed_at AS receiptAt,r.credit_amount AS receiptAmount,
      ${openRouterMatchedAmount('d.date')} AS matchedAmount,
      w.observed_at AS withdrawnAt,t.minimum_absolute_increase AS minimumAbsoluteIncrease,
      t.minimum_relative_increase_bps AS minimumRelativeIncreaseBps
    FROM scope s LEFT JOIN accounts a ON a.id=s.id AND s.count=1
    LEFT JOIN days d ON s.count=1
    ${openRouterDayJoins('a.id','d.date',scheduled ? undefined : '?4')}
    LEFT JOIN cost_anomaly_thresholds t ON t.currency='USD' AND s.count=1
    ORDER BY d.date
  `).bind(connectionId ?? null,start,date,...(scheduled ? [] : [cutoff])).all<LedgerDay>();
}

function assessAccount(results:LedgerDay[],date:string,cutoff:string) {
  const thresholds = results[0]!;
  const days = results.map(row=>readDay(row,cutoff));
  const assessment = evaluateDailyCostAnomaly({date,currency,
    minimumAbsoluteIncrease:thresholds.minimumAbsoluteIncrease ?? defaultCostAnomalyThresholds.minimumAbsoluteIncrease,
    minimumRelativeIncreaseBps:thresholds.minimumRelativeIncreaseBps ?? defaultCostAnomalyThresholds.minimumRelativeIncreaseBps,
    samples:days.flatMap(day=>day.reading ? [day.reading] : [])
  });
  return {assessment,days};
}

export async function loadOpenRouterCostAnomalies(db:D1Database,now = new Date(),
  {connectionId,date:requested}: {connectionId?:string;date?:string} = {}):Promise<OpenRouterCostAnomalyReport> {
  const date = openRouterCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const cutoff = now.toISOString();
  const {results} = await loadAccountDays(db,date,connectionId,cutoff);
  const {connectionId:id,label,accountCount} = results[0]!;
  const meta = {provider:'openrouter' as const,date,sourceRef:openRouterActivitySourceRef};
  if (!id || label === null) return {...meta,state:accountCount ? 'ambiguous_scope' : 'no_connection',connection:null,series:[]};
  const {assessment,days} = assessAccount(results,date,cutoff);
  const candidate = days.at(-1)!;
  const comparable = days.flatMap(day=>day.state === 'comparable' && day.reading ? [day.reading] : []);
  const details = await loadDetails(db,id,assessment,comparable);
  return {...meta,state:'assessed',connection:{id,label},
    series:[{receiptState:candidate.state,observedAt:candidate.observedAt,assessment,details}]};
}

export async function loadOpenRouterCostIncidentAssessment(db:D1Database,pending:CostAnomalyPending):
Promise<{account:DailyCostAnomaly;proof:string;previousComparableAmount:string|null}|null> {
  const {date,observedThrough,reportedCost} = pending;
  if (pending.provider !== 'openrouter' || pending.metricId !== openRouterActivityMetric || pending.currency !== currency ||
      pending.billingAccountKey !== null || !isOpenRouterLedgerAmount(reportedCost,observedThrough) ||
      openRouterCostAnomalyDate(undefined,new Date(observedThrough)) !== date ||
      pending.sourceRecordKey !== JSON.stringify([openRouterActivityMetric,'account',currency,date+'T00:00:00.000Z',
        observedThrough.slice(0,10)+'T00:00:00.000Z'])) return null;
  const {results} = await loadAccountDays(db,date,pending.connectionId,observedThrough,true);
  const candidate = results.at(-1);
  if (results.length !== lookbackDays+1 || candidate?.connectionId !== pending.connectionId || candidate.date !== date ||
      candidate.receiptAt !== observedThrough || candidate.matchedAmount !== reportedCost || candidate.matchedAmount?.startsWith('-') ||
      results.some(row=>[row.receiptAt,row.ledgerObservedAt,row.withdrawnAt].some(at=>at !== null && at > observedThrough))) return null;
  const {assessment,days} = assessAccount(results,date,observedThrough);
  if (assessment.kind === 'unavailable') return null;
  const previous = days.at(-2);
  const proof = JSON.stringify(results.map(row=>[row.date,row.ledgerObservedAt,row.receiptAt,row.receiptAmount,
    row.matchedAmount,row.withdrawnAt]));
  return {account:assessment,proof,previousComparableAmount:previous?.state === 'comparable' ? previous.reading?.amount ?? null : null};
}
