import { githubScheduledProductOptIn, loadGitHubScheduledProducts, type GitHubScheduledProducts } from './github-product-anomaly-evidence.ts';
import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { githubPersonalAnomalyEligible, githubPersonalAnomalySnapshotCtes } from './github-personal-cost-anomaly-tracking.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import type { DailyCostEvidenceReport, DailyCostReading } from './daily-cost-evidence.ts';
import { loadGitHubPersonalCostEvidence, verifiedGitHubPersonalPayer } from './github-cost-comparison.ts';
import { loadGitHubCostProducts, validGitHubCostAmount } from './github-cost-product-receipts.ts';
import { githubCostAnalysisScope } from './github-manual-cost-comparison.ts';
import { loadGitHubOrganizationCostEvidence } from './github-organization-cost-comparison.ts';
import { historyDate, latestHistoryDate } from './history.ts';

const dayMs = 86_400_000;
const lookbackDays = 28;
const maxProducts = 32;
const maxFindings = 5;
const maxProductReportBytes = 48 * 1024;

export interface GitHubPersonalAnomalyGroupReport {
  present: number;
  comparable: number;
  anomalous: number;
  findings: Array<{id:string;label:string;assessment:DailyCostAnomaly}>;
}

export interface GitHubPersonalCostAnomalySeries {
  receiptState: 'comparable' | 'adjustment' | 'missing' | 'empty' | 'partial' | 'conflicting' | 'unverified';
  observedAt: string | null;
  readings: Array<{date:string;amount:string;observedAt:string}>;
  assessment: DailyCostAnomaly;
  details: {
    state: 'ready' | 'unavailable' | 'not_applicable';
    products: GitHubPersonalAnomalyGroupReport | null;
  };
}

export interface GitHubPersonalCostAnomalyReport {
  provider: 'github';
  date: string;
  sourceRef: string;
  state: 'no_connection' | 'ambiguous_scope' | 'too_many' | 'assessed';
  connection: {id:string;label:string} | null;
  series: GitHubPersonalCostAnomalySeries[];
}

export function githubPersonalCostAnomalyDate(value:unknown,now:Date):string|null {
  const latest = latestHistoryDate('github',now.getTime());
  const date = value === undefined ? latest : value;
  return historyDate(date) && date >= '0000-01-29' && date <= latest ? date : null;
}

async function assessProducts(db:D1Database,connectionId:string,account:DailyCostAnomaly,readings:DailyCostReading[],
  observedThrough:string,focusedProduct?:string):
Promise<GitHubPersonalCostAnomalySeries['details']> {
  if (account.kind === 'unavailable') return {state:'not_applicable',products:null};
  const eligible = readings.filter(({amount}) => !amount.startsWith('-'));
  const stored = await loadGitHubCostProducts(db,connectionId,eligible,observedThrough);
  const candidate = stored?.at(-1);
  if (!stored || !candidate || candidate.length > maxProducts) return {state:'unavailable',products:null};

  const amounts = stored.map(products => new Map(products.map(({id,amount}) => [id,amount])));
  const findings: GitHubPersonalAnomalyGroupReport['findings'] = [];
  let comparable = 0;
  for (const {id,label} of candidate) {
    const samples = eligible.map(({date},i) => ({date,amount:amounts[i]?.get(id) ?? null}));
    // A missing or negative product amount has no comparable consumption value.
    if (samples.some(({amount}) => amount === null || amount.startsWith('-'))) continue;
    const assessment = evaluateDailyCostAnomaly({date:account.date,currency:'USD',...account.thresholds,samples});
    if (assessment.kind === 'unavailable') continue;
    comparable++;
    if (assessment.kind !== 'normal') findings.push({id,label,assessment});
  }
  findings.sort((a,b) => {
    if (focusedProduct && (a.id===focusedProduct || b.id===focusedProduct)) return a.id===focusedProduct ? -1 : 1;
    const diff = subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return diff === '0' ? a.id.localeCompare(b.id) : diff.startsWith('-') ? -1 : 1;
  });
  const products = {present:candidate.length,comparable,anomalous:findings.length,findings:findings.slice(0,maxFindings)};
  return new TextEncoder().encode(JSON.stringify(products)).byteLength <= maxProductReportBytes
    ? {state:'ready',products} : {state:'unavailable',products:null};
}

export async function assessGitHubCostAccount(db:D1Database,date:string,samples:Array<{date:string;amount:string}>) {
  const [rule] = await loadCostAnomalyThresholds(db,['USD']);
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps} = rule ?? defaultCostAnomalyThresholds;
  return evaluateDailyCostAnomaly({date,currency:'USD',samples,minimumAbsoluteIncrease,minimumRelativeIncreaseBps});
}

function anomalyRange(requested:string|undefined,now:Date) {
  const date = githubPersonalCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const epoch = Date.parse(date);
  const start = new Date(epoch - lookbackDays * dayMs).toISOString().slice(0,10);
  const end = new Date(epoch + dayMs).toISOString().slice(0,10);
  return {start,end,candidateDate:date,observedThrough:now.toISOString()};
}

type ReviewSelection = {connectionId?:string;date?:string;focusedProduct?:string};
type ReviewEvidence = DailyCostEvidenceReport & {candidate?:Pick<GitHubPersonalCostAnomalySeries,'receiptState'|'observedAt'>};

async function buildGitHubAnomalyReport(db:D1Database,{candidateDate:date,observedThrough}:ReturnType<typeof anomalyRange>,
  evidence:ReviewEvidence,sourceRef:string,focusedProduct?:string):Promise<GitHubPersonalCostAnomalyReport> {
  const base = {provider:'github',date,sourceRef,connection:evidence.connection} as const;
  if (evidence.state !== 'ready') return {...base,state:evidence.state,series:[]};

  const readings = evidence.rows.map(({date,amount,observedAt}) => ({date,amount,observedAt}));
  const assessment = await assessGitHubCostAccount(db,date,readings);
  const candidate = evidence.candidate ?? {receiptState:'missing',observedAt:null} as const;
  const details = await assessProducts(db,evidence.connection.id,assessment,evidence.rows,observedThrough,focusedProduct);
  return {...base,state:'assessed',series:[{...candidate,readings,assessment,details}]};
}

export async function loadGitHubPersonalCostAnomalies(db:D1Database,now = new Date(),
  {connectionId,date}:ReviewSelection = {}):Promise<GitHubPersonalCostAnomalyReport> {
  const range = anomalyRange(date,now);
  const evidence = await loadGitHubPersonalCostEvidence(db,{...range,connectionId});
  return buildGitHubAnomalyReport(db,range,evidence,githubPersonalSummaryUrl);
}

export async function loadGitHubCostAnomalies(db:D1Database,now:Date,{connectionId,date,focusedProduct}:ReviewSelection):Promise<GitHubPersonalCostAnomalyReport> {
  const range = anomalyRange(date,now);
  const scope = await githubCostAnalysisScope(db,range.observedThrough,connectionId);
  if (scope.state !== 'selected') return {provider:'github',date:range.candidateDate,state:scope.state,connection:null,series:[],
    sourceRef:'https://docs.github.com/en/rest/billing/usage'};
  const options = {...range,connectionId:scope.connection.id};
  const organization = Boolean(scope.connection.organization);
  const evidence = organization ? await loadGitHubOrganizationCostEvidence(db,options) : await loadGitHubPersonalCostEvidence(db,options);
  return buildGitHubAnomalyReport(db,range,evidence,organization ? githubOrganizationSummaryUrl : githubPersonalSummaryUrl,focusedProduct);
}

type IncidentReceipt = {start:string;observedAt:string;sourceKey:string|null;amount:string|null};

export async function loadGitHubPersonalCostIncidentAssessment(db:D1Database,pending:CostAnomalyPending,now:Date):
Promise<{account:DailyCostAnomaly;proof:string;previousComparableAmount:string|null;products?:GitHubScheduledProducts}|null> {
  const {date,observedThrough,billingAccountKey,reportedCost,sourceRecordKey} = pending;
  const cutoff = now.toISOString();
  if (pending.provider!=='github' || pending.metricId!==githubPersonalMeteredMetric || pending.currency!=='USD' ||
      date!==githubPersonalCostAnomalyDate(undefined,now) || observedThrough>cutoff || !billingAccountKey || !sourceRecordKey ||
      !validGitHubCostAmount(reportedCost) || reportedCost.startsWith('-')) return null;
  const result = await db.prepare(`WITH ${githubPersonalAnomalySnapshotCtes('?11')} SELECT proof,${githubScheduledProductOptIn} AS productOptIn
    FROM github_snapshot CROSS JOIN cost_anomaly_progress p JOIN connections c ON p.connection_id=c.id
    WHERE p.connection_id=?1 AND p.metric_id=?2 AND p.currency=?3 AND p.pending_day=?4 AND p.pending_generation=?5
      AND p.pending_token=?6 AND p.pending_at=?7 AND p.pending_billing_account_key=?8 AND p.pending_source_record_key=?9
      AND p.pending_reported_cost=?10 AND ${githubPersonalAnomalyEligible}`)
    .bind(pending.connectionId,pending.metricId,pending.currency,date,pending.generation,pending.token,observedThrough,
      billingAccountKey,sourceRecordKey,reportedCost,cutoff).first<{proof:string|null;productOptIn:number}>();
  if (!result?.proof) return null;
  const [payer,user,rows]:[string,string,IncidentReceipt[]] = JSON.parse(result.proof);
  if (payer!==billingAccountKey || !await verifiedGitHubPersonalPayer(user,payer)) return null;
  const candidate = rows.at(-1);
  if (!candidate || candidate.start!==date+'T00:00:00.000Z' || candidate.observedAt!==observedThrough ||
      candidate.sourceKey!==sourceRecordKey || candidate.amount!==reportedCost) return null;
  const readings = rows.flatMap(({start,amount})=>validGitHubCostAmount(amount) ? [{date:start.slice(0,10),amount}] : []);
  const account = await assessGitHubCostAccount(db,date,readings);
  if (account.kind==='unavailable') return null;
  const previous = new Date(Date.parse(date)-dayMs).toISOString().slice(0,10);
  const previousAmount = readings.find(row=>row.date===previous)?.amount;
  const products=result.productOptIn ? await loadGitHubScheduledProducts(db,pending.connectionId,payer,user,
    rows.map(({start,...row})=>({...row,date:start.slice(0,10)})),account,cutoff) : undefined;
  return {account,proof:result.proof,...(products && {products}),previousComparableAmount:previousAmount?.startsWith('-') ? null : previousAmount ?? null};
}
