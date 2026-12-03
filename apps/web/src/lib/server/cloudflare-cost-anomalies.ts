import { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { cloudflareBillingSourceRef, loadCloudflareCostEvidence, type CloudflareCostReading } from './cloudflare-cost-evidence.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { cloudflareAnomalyMetric } from './cloudflare-cost-anomaly-tracking.ts';

const dayMs = 86_400_000;
const dayAt = (time: number) => new Date(time).toISOString().slice(0,10);
const maxCurrencies = 16;
const maxCandidateProducts = 64;
const maxFindings = 5;
const fits = (report: CloudflareCostAnomalyReport) => new TextEncoder().encode(JSON.stringify(report)).byteLength <= 64 * 1024;

export function cloudflareCostAnomalyDate(value: unknown, now: Date): string | null {
  const today = dayAt(now.getTime());
  const date = value === undefined ? dayAt(Date.parse(today) - dayMs) : value;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    date < '0000-01-29' || date >= today) return null;
  const time = Date.parse(date);
  return Number.isFinite(time) && dayAt(time) === date ? date : null;
}

export interface CloudflareCostAnomalyProductReport {
  present: number;
  comparable: number;
  anomalous: number;
  findings: Array<{id:string;label:string;assessment:DailyCostAnomaly}>;
}

export interface CloudflareCostAnomalySeries {
  receiptState: 'comparable' | 'adjustment' | 'unverified' | 'missing';
  assessment: DailyCostAnomaly;
  billingPeriodStart: string | null;
  observedAt: string | null;
  details: {
    state: 'ready' | 'unavailable' | 'too_many';
    products: CloudflareCostAnomalyProductReport;
  };
}

export interface CloudflareCostAnomalyReport {
  provider: 'cloudflare';
  date: string;
  sourceRef: string;
  state: 'no_connection' | 'ambiguous_scope' | 'too_many' | 'unavailable' | 'assessed';
  connection: {id:string;label:string} | null;
  series: CloudflareCostAnomalySeries[];
}

const emptyDetails = (state: 'unavailable' | 'too_many'): CloudflareCostAnomalySeries['details'] =>
  ({state,products:{present:0,comparable:0,anomalous:0,findings:[]}});

function assessProducts(account: DailyCostAnomaly, rows: CloudflareCostReading[],
  products: NonNullable<CloudflareCostReading['services']>): CloudflareCostAnomalySeries['details'] {
  const report: CloudflareCostAnomalyProductReport = {present:products.length,comparable:0,anomalous:0,findings:[]};
  for (const {id,label} of products) {
    const samples = rows.map(row => ({
      date:row.date,amount:row.productStates.get(id) === 'comparable'
        ? row.services?.find(service => service.id === id)?.amount ?? null : null
    }));
    const assessment = evaluateDailyCostAnomaly({date:account.date,currency:account.currency,...account.thresholds,samples});
    if (assessment.kind === 'unavailable') continue;
    report.comparable++;
    if (assessment.kind !== 'normal') report.findings.push({id,label,assessment});
  }
  report.findings.sort((a,b) => {
    const difference = subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return difference === '0' ? a.id.localeCompare(b.id) : difference.startsWith('-') ? -1 : 1;
  });
  report.anomalous = report.findings.length;
  report.findings = report.findings.slice(0,maxFindings);
  return {state:'ready',products:report};
}

function assessCurrency(date: string, currency: string, rows: CloudflareCostReading[],
  thresholds: DailyCostAnomalyThresholds, tooManyProducts: boolean): CloudflareCostAnomalySeries {
  const candidate = rows.find(row => row.date === date);
  const sameCycle = candidate ? rows.filter(row => row.billingPeriodStart === candidate.billingPeriodStart) : [];
  const receiptState = candidate?.receiptState ?? 'missing';
  const samples = sameCycle.map(row => ({date:row.date,amount:row.receiptState === 'comparable' ? row.amount : null}));
  let assessment = evaluateDailyCostAnomaly({date,currency,...thresholds,samples});
  if (candidate && receiptState !== 'comparable') {
    // Keep a confirmed financial amount visible even when it cannot be scored as ordinary spend.
    assessment = {...assessment,observed:candidate.amount,
      reason:receiptState === 'adjustment' ? 'excluded_adjustment' : 'missing_candidate'};
  }
  const products = candidate?.services;
  const details = products?.length
    ? tooManyProducts ? emptyDetails('too_many') : assessProducts(assessment,sameCycle,products)
    : emptyDetails('unavailable');
  return {assessment,receiptState,observedAt:candidate?.observedAt ?? null,billingPeriodStart:candidate?.billingPeriodStart ?? null,details};
}

export async function loadCloudflareCostAnomalies(db: D1Database, now = new Date(),
  {connectionId,date:requested}: {connectionId?:string;date?:string} = {}): Promise<CloudflareCostAnomalyReport> {
  const date = cloudflareCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const time = Date.parse(date);
  const history = await loadCloudflareCostEvidence(db,{start:dayAt(time - 28 * dayMs),end:dayAt(time + dayMs),
    observedThrough:now.toISOString(),connectionId,includeServices:true});
  const report: CloudflareCostAnomalyReport = {provider:'cloudflare',sourceRef:cloudflareBillingSourceRef,
    date,connection:history.connection,state:history.state === 'ready' ? 'unavailable' : history.state,series:[]};
  if (!fits(report)) return {...report,connection:null,state:'too_many'};
  if (history.state !== 'ready' || !history.currencies.length) return report;
  if (history.currencies.length > maxCurrencies) return {...report,state:'too_many'};
  const rules = await loadCostAnomalyThresholds(db,history.currencies);
  const byCurrency = Map.groupBy(history.rows,row => row.currency);
  const candidateCount = history.rows.reduce((count,row) => count + (row.date === date ? row.services?.length ?? 0 : 0),0);
  report.state = 'assessed';
  report.series = history.currencies.map(currency => assessCurrency(date,currency,byCurrency.get(currency) ?? [],
    rules.find(rule => rule.currency === currency) ?? defaultCostAnomalyThresholds,candidateCount > maxCandidateProducts));

  if (!fits(report)) {
    for (const series of report.series) if (series.details.state === 'ready') series.details = emptyDetails('too_many');
    if (!fits(report)) return {...report,state:'too_many',series:[]};
  }
  return report;
}

export async function loadCloudflareCostIncidentAssessment(db:D1Database, pending:CostAnomalyPending):Promise<DailyCostAnomaly|null> {
  const {connectionId,date,currency,observedThrough,sourceRecordKey,billingAccountKey} = pending;
  const cutoff = new Date(observedThrough);
  if (pending.provider !== 'cloudflare' || pending.metricId !== cloudflareAnomalyMetric || !billingAccountKey ||
      !Number.isFinite(cutoff.getTime()) || cutoff.toISOString() !== observedThrough ||
      cloudflareCostAnomalyDate(undefined,cutoff) !== date || sourceRecordKey !== JSON.stringify([date,currency,observedThrough])) return null;
  const time = Date.parse(date);
  const history = await loadCloudflareCostEvidence(db,{start:dayAt(time-28*dayMs),end:dayAt(time+dayMs),connectionId,observedThrough});
  if (history.state !== 'ready' || history.billingAccountKey !== billingAccountKey || history.currencies.length > maxCurrencies) return null;
  const rows = history.rows.filter(row=>row.currency === currency);
  if (!rows.some(row=>row.date === date && row.observedAt === observedThrough && row.sourceRecordKey === sourceRecordKey)) return null;
  const [rule] = await loadCostAnomalyThresholds(db,[currency]);
  const {assessment} = assessCurrency(date,currency,rows,rule ?? defaultCostAnomalyThresholds,false);
  return assessment.kind === 'unavailable' ? null : assessment;
}
