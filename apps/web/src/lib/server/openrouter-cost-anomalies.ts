import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { historyDate,latestHistoryDate } from './history.ts';
import {
  isOpenRouterLedgerAmount,loadOpenRouterActivityBreakdowns,openRouterActivityMetric,openRouterActivitySourceRef,openRouterWithdrawal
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

export async function loadOpenRouterCostAnomalies(db:D1Database,now = new Date(),
  {connectionId,date:requested}: {connectionId?:string;date?:string} = {}):Promise<OpenRouterCostAnomalyReport> {
  const date = openRouterCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const start = new Date(Date.parse(date) - lookbackDays * dayMs).toISOString().slice(0,10);
  const cutoff = now.toISOString();
  const accountFilter = connectionId === undefined ? '?1 IS NULL' : 'id=?1';
  // The report joins at most 29 dates to the current receipts and exact ledger keys in one SQLite snapshot.
  const {results} = await db.prepare(`
    WITH RECURSIVE accounts AS (SELECT id,label FROM connections WHERE provider_id='openrouter'
      AND ${accountFilter} LIMIT 2),
    scope AS (SELECT COUNT(*) AS count,MIN(id) AS id FROM accounts),
    days(date) AS (SELECT ?2 UNION ALL SELECT date(date,'+1 day') FROM days WHERE date<?3),
    periods AS (SELECT date,date || 'T00:00:00.000Z' AS utcStart,
      date(date,'+1 day') || 'T00:00:00.000Z' AS utcEnd FROM days)
    SELECT s.count AS accountCount,a.id AS connectionId,a.label,d.date,d.utcEnd AS chargeEnd,
      m.observed_at AS ledgerObservedAt,r.observed_at AS receiptAt,r.credit_amount AS receiptAmount,
      CASE WHEN m.mapping_version='openrouter/2' AND m.source_type='provider_api' AND m.source_ref='${openRouterActivitySourceRef}'
        AND m.metric_id='${openRouterActivityMetric}' AND m.billing_currency='USD' AND m.billing_account_key IS NULL
        AND m.resource_id IS NULL AND m.scope='account' AND m.grain='daily' AND m.completeness='complete'
        AND m.billed_cost IS NULL AND m.reported_date IS NULL
        AND m.charge_period_start=d.utcStart AND m.charge_period_end=d.utcEnd
        AND m.observed_at=r.observed_at AND m.reported_cost=r.credit_amount
        AND (w.observed_at IS NULL OR w.observed_at<m.observed_at) THEN m.reported_cost END AS matchedAmount,
      w.observed_at AS withdrawnAt,t.minimum_absolute_increase AS minimumAbsoluteIncrease,
      t.minimum_relative_increase_bps AS minimumRelativeIncreaseBps
    FROM scope s LEFT JOIN accounts a ON a.id=s.id AND s.count=1
    LEFT JOIN periods d ON s.count=1
    LEFT JOIN openrouter_activity_receipts r ON r.connection_id=a.id AND r.charge_date=d.date
    LEFT JOIN cost_records m ON m.connection_id=a.id
      AND m.source_record_key=json_array('${openRouterActivityMetric}','account','USD',d.utcStart,d.utcEnd)
    LEFT JOIN cost_records w ON w.connection_id=a.id
      AND w.source_record_key=json_array('${openRouterWithdrawal}',d.date) AND w.mapping_version='${openRouterWithdrawal}'
      AND w.observed_at<=?4
    LEFT JOIN cost_anomaly_thresholds t ON t.currency='USD' AND s.count=1
    ORDER BY d.date
  `).bind(connectionId ?? null,start,date,cutoff).all<LedgerDay>();
  const {connectionId:id,label,accountCount,...thresholds} = results[0]!;
  const meta = {provider:'openrouter' as const,date,sourceRef:openRouterActivitySourceRef};
  if (!id || label === null) return {...meta,state:accountCount ? 'ambiguous_scope' : 'no_connection',connection:null,series:[]};
  const days = results.map(row=>readDay(row,cutoff));
  const candidate = days.at(-1)!;
  const assessment = evaluateDailyCostAnomaly({date,currency,
    minimumAbsoluteIncrease:thresholds.minimumAbsoluteIncrease ?? defaultCostAnomalyThresholds.minimumAbsoluteIncrease,
    minimumRelativeIncreaseBps:thresholds.minimumRelativeIncreaseBps ?? defaultCostAnomalyThresholds.minimumRelativeIncreaseBps,
    samples:days.flatMap(day=>day.reading ? [day.reading] : [])
  });
  const comparable = days.flatMap(day=>day.state === 'comparable' && day.reading ? [day.reading] : []);
  const details = await loadDetails(db,id,assessment,comparable);
  return {...meta,state:'assessed',connection:{id,label},
    series:[{receiptState:candidate.state,observedAt:candidate.observedAt,assessment,details}]};
}
