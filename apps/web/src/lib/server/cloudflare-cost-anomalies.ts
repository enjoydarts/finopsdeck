import { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyThresholds, type DailyCostSample } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { cloudflareBillingSourceRef, loadCloudflareCostEvidence, type CloudflareCostReading,
  type CloudflareProductReading } from './cloudflare-cost-evidence.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { cloudflareAnomalyMetric } from './cloudflare-cost-anomaly-tracking.ts';

const dayMs = 86_400_000;
const dayAt = (time: number) => new Date(time).toISOString().slice(0,10);
const maxCurrencies = 16;
const maxCandidateProducts = 64;
const maxCandidateZones = 64;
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

export interface CloudflareCostAnomalyZoneReport {
  state: 'ready' | 'unavailable' | 'too_many';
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
  zones: CloudflareCostAnomalyZoneReport;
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

const emptyZones = (state:'unavailable'|'too_many'):CloudflareCostAnomalyZoneReport =>
  ({state,present:0,comparable:0,anomalous:0,findings:[]});

export interface CloudflareProductAssessment {
  id:string;
  label:string;
  billingPeriodStart:string;
  assessment:DailyCostAnomaly;
}

interface ZoneReceiptDay { date:string; observedAt:string }

interface CloudflareZoneAssessment extends CloudflareProductAssessment {
  previousObservedAt:string|null;
  receiptDates:string[];
}

export interface CloudflareScheduledZones {
  assessments:CloudflareZoneAssessment[];
  receiptDays:ZoneReceiptDay[];
}

function assessProducts(date:string,currency:string,rows:CloudflareProductReading[],thresholds:DailyCostAnomalyThresholds) {
  const candidates = rows.filter(row=>row.date === date);
  const byId = Map.groupBy(rows,row=>row.id);
  const assessments:CloudflareProductAssessment[] = [];
  for (const {id,label,billingPeriodStart} of candidates) {
    const samples = byId.get(id)!.filter(row=>row.billingPeriodStart === billingPeriodStart);
    const assessment = evaluateDailyCostAnomaly({date,currency,...thresholds,samples});
    if (assessment.kind !== 'unavailable') assessments.push({id,label,billingPeriodStart,assessment});
  }
  return {candidates,assessments};
}

function summarizeFindings(present:number,assessments:CloudflareCostAnomalyProductReport['findings']):CloudflareCostAnomalyProductReport {
  const findings = assessments.filter(row=>row.assessment.kind !== 'normal').sort((a,b) => {
    const difference = subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return difference === '0' ? a.id.localeCompare(b.id) : difference.startsWith('-') ? -1 : 1;
  });
  return {present,comparable:assessments.length,anomalous:findings.length,
    findings:findings.slice(0,maxFindings).map(({id,label,assessment})=>({id,label,assessment}))};
}

function productDetails(date:string,currency:string,rows:CloudflareProductReading[],thresholds:DailyCostAnomalyThresholds,
  tooManyProducts:boolean):CloudflareCostAnomalySeries['details'] {
  if (tooManyProducts) return emptyDetails('too_many');
  const {candidates,assessments} = assessProducts(date,currency,rows,thresholds);
  if (!candidates.length) return emptyDetails('unavailable');
  return {state:'ready',products:summarizeFindings(candidates.length,assessments)};
}

function assessZones(candidate:CloudflareCostReading,resources:NonNullable<CloudflareCostReading['resources']>,
  rows:CloudflareCostReading[],thresholds:DailyCostAnomalyThresholds):CloudflareScheduledZones {
  const byId = new Map<string,(DailyCostSample & ZoneReceiptDay)[]>(resources.map(zone=>[zone.id,[]]));
  for (const row of rows) {
    if (row.receiptState !== 'comparable' || row.billingPeriodStart !== candidate.billingPeriodStart) continue;
    for (const zone of row.resources ?? []) byId.get(zone.id)?.push({date:row.date,observedAt:row.observedAt,amount:zone.amount});
  }
  const assessments:CloudflareZoneAssessment[] = [];
  const usedDays = new Map<string,string>();
  const previousDay = dayAt(Date.parse(candidate.date) - dayMs);
  for (const {id,label} of resources) {
    const samples = byId.get(id)!;
    const assessment = evaluateDailyCostAnomaly({date:candidate.date,currency:candidate.currency,...thresholds,samples});
    if (assessment.kind === 'unavailable') continue;
    const previousObservedAt = samples.find(sample=>sample.date === previousDay)?.observedAt ?? null;
    assessments.push({id,label,billingPeriodStart:candidate.billingPeriodStart,assessment,previousObservedAt,
      receiptDates:samples.map(sample=>sample.date)});
    for (const {date,observedAt} of samples) usedDays.set(date,observedAt);
  }
  return {assessments,receiptDays:[...usedDays].sort(([left],[right])=>left.localeCompare(right))
    .map(([date,observedAt])=>({date,observedAt}))};
}

function candidateZoneCount(rows:CloudflareCostReading[],date:string) {
  return rows.reduce((sum,row)=>sum + (row.date === date && row.receiptState === 'comparable' ? row.resources?.length ?? 0 : 0),0);
}

function zoneDetails(candidate:CloudflareCostReading|undefined,rows:CloudflareCostReading[],
  thresholds:DailyCostAnomalyThresholds,tooManyZones:boolean):CloudflareCostAnomalyZoneReport {
  if (candidate?.receiptState !== 'comparable' || !candidate.resources) return emptyZones('unavailable');
  if (tooManyZones) return emptyZones('too_many');
  const {assessments} = assessZones(candidate,candidate.resources,rows,thresholds);
  return {state:'ready',...summarizeFindings(candidate.resources.length,assessments)};
}

function assessCurrency(date: string, currency: string, rows: CloudflareCostReading[],
  thresholds: DailyCostAnomalyThresholds): Omit<CloudflareCostAnomalySeries,'details'|'zones'> {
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
  return {assessment,receiptState,observedAt:candidate?.observedAt ?? null,billingPeriodStart:candidate?.billingPeriodStart ?? null};
}

export async function loadCloudflareCostAnomalies(db: D1Database, now = new Date(),
  {connectionId,date:requested}: {connectionId?:string;date?:string} = {}): Promise<CloudflareCostAnomalyReport> {
  const date = cloudflareCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const time = Date.parse(date);
  const history = await loadCloudflareCostEvidence(db,{start:dayAt(time - 28 * dayMs),end:dayAt(time + dayMs),
    observedThrough:now.toISOString(),connectionId,includeIndependentProducts:true,includeResources:true,ordinaryZoneResourcesOnly:true});
  const report: CloudflareCostAnomalyReport = {provider:'cloudflare',sourceRef:cloudflareBillingSourceRef,
    date,connection:history.connection,state:history.state === 'ready' ? 'unavailable' : history.state,series:[]};
  if (!fits(report)) return {...report,connection:null,state:'too_many'};
  if (history.state !== 'ready' || !history.currencies.length) return report;
  if (history.currencies.length > maxCurrencies) return {...report,state:'too_many'};
  const rules = await loadCostAnomalyThresholds(db,history.currencies);
  const byCurrency = Map.groupBy(history.rows,row => row.currency);
  const productsByCurrency = Map.groupBy(history.products,row=>row.currency);
  const candidateCount = history.products.filter(row=>row.date === date).length;
  const zoneCount = candidateZoneCount(history.rows,date);
  report.state = 'assessed';
  report.series = history.currencies.map(currency => {
    const thresholds = rules.find(rule=>rule.currency === currency) ?? defaultCostAnomalyThresholds;
    const products = productsByCurrency.get(currency) ?? [];
    const rows = byCurrency.get(currency) ?? [];
    const account = assessCurrency(date,currency,rows,thresholds);
    return {...account,observedAt:account.observedAt ?? products.find(row=>row.date === date)?.observedAt ?? null,
      zones:zoneDetails(rows.find(row=>row.date === date),rows,thresholds,zoneCount > maxCandidateZones),
      details:productDetails(date,currency,products,thresholds,candidateCount > maxCandidateProducts)};
  });

  if (!fits(report)) {
    for (const series of report.series) if (series.zones.state === 'ready') series.zones = emptyZones('too_many');
  }
  if (!fits(report)) {
    for (const series of report.series) if (series.details.state === 'ready') series.details = emptyDetails('too_many');
    if (!fits(report)) return {...report,state:'too_many',series:[]};
  }
  return report;
}

export async function loadCloudflareCostIncidentAssessment(db:D1Database, pending:CostAnomalyPending):
Promise<{account:DailyCostAnomaly;products:CloudflareProductAssessment[];zones?:CloudflareScheduledZones}|null> {
  const {connectionId,date,currency,observedThrough,sourceRecordKey,billingAccountKey} = pending;
  const cutoff = new Date(observedThrough);
  if (pending.provider !== 'cloudflare' || pending.metricId !== cloudflareAnomalyMetric || !billingAccountKey ||
      !Number.isFinite(cutoff.getTime()) || cutoff.toISOString() !== observedThrough ||
      cloudflareCostAnomalyDate(undefined,cutoff) !== date || sourceRecordKey !== JSON.stringify([date,currency,observedThrough])) return null;
  const time = Date.parse(date);
  const history = await loadCloudflareCostEvidence(db,{start:dayAt(time-28*dayMs),end:dayAt(time+dayMs),connectionId,observedThrough,
    includeIndependentProducts:true,includeResources:true,ordinaryZoneResourcesOnly:true});
  if (history.state !== 'ready' || history.billingAccountKey !== billingAccountKey || history.currencies.length > maxCurrencies) return null;
  const rows = history.rows.filter(row=>row.currency === currency);
  const productRows = history.products.filter(row=>row.currency === currency);
  if (![...rows,...productRows].some(row=>row.date === date && row.observedAt === observedThrough)) return null;
  const [rule] = await loadCostAnomalyThresholds(db,[currency]);
  const thresholds = rule ?? defaultCostAnomalyThresholds;
  const {assessment:account} = assessCurrency(date,currency,rows,thresholds);
  const {assessments:products} = assessProducts(date,currency,productRows,thresholds);
  const candidate = rows.find(row=>row.date === date && row.observedAt === observedThrough);
  const zones = candidate?.receiptState === 'comparable' && candidate.resources?.length &&
    candidateZoneCount(history.rows,date) <= maxCandidateZones ? assessZones(candidate,candidate.resources,rows,thresholds) : undefined;
  return account.kind === 'unavailable' && !products.length && !zones?.assessments.length ? null :
    {account,products,...(zones?.assessments.length && {zones})};
}
