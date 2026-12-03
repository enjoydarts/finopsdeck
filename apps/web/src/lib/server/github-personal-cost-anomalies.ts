import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { loadGitHubPersonalCostEvidence } from './github-cost-comparison.ts';
import { loadGitHubCostProducts } from './github-cost-product-receipts.ts';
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

async function assessProducts(db:D1Database,connectionId:string,account:DailyCostAnomaly,readings:DailyCostReading[]):
Promise<GitHubPersonalCostAnomalySeries['details']> {
  if (account.kind === 'unavailable') return {state:'not_applicable',products:null};
  const eligible = readings.filter(({amount}) => !amount.startsWith('-'));
  const stored = await loadGitHubCostProducts(db,connectionId,eligible);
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
    const diff = subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return diff === '0' ? a.id.localeCompare(b.id) : diff.startsWith('-') ? -1 : 1;
  });
  const products = {present:candidate.length,comparable,anomalous:findings.length,findings:findings.slice(0,maxFindings)};
  return new TextEncoder().encode(JSON.stringify(products)).byteLength <= maxProductReportBytes
    ? {state:'ready',products} : {state:'unavailable',products:null};
}

export async function loadGitHubPersonalCostAnomalies(db:D1Database,now = new Date(),
  {connectionId,date:requested}: {connectionId?:string;date?:string} = {}):Promise<GitHubPersonalCostAnomalyReport> {
  const date = githubPersonalCostAnomalyDate(requested,now);
  if (!date) throw new RangeError('invalid_date');
  const epoch = Date.parse(date);
  const start = new Date(epoch - lookbackDays * dayMs).toISOString().slice(0,10);
  const end = new Date(epoch + dayMs).toISOString().slice(0,10);
  const evidence = await loadGitHubPersonalCostEvidence(db,{connectionId,start,end,candidateDate:date,observedThrough:now.toISOString()});
  const base = {provider:'github',date,sourceRef:githubPersonalSummaryUrl,connection:evidence.connection} as const;
  if (evidence.state !== 'ready') return {...base,state:evidence.state,series:[]};

  const [rule] = await loadCostAnomalyThresholds(db,['USD']);
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps} = rule ?? defaultCostAnomalyThresholds;
  const readings = evidence.rows.map(({date,amount,observedAt}) => ({date,amount,observedAt}));
  const assessment = evaluateDailyCostAnomaly({date,currency:'USD',samples:readings,minimumAbsoluteIncrease,minimumRelativeIncreaseBps});
  const candidate = evidence.candidate ?? {receiptState:'missing',observedAt:null} as const;
  const details = await assessProducts(db,evidence.connection.id,assessment,evidence.rows);
  return {...base,state:'assessed',series:[{...candidate,readings,assessment,details}]};
}
