import { awsCostExplorerDay } from '../../../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import { evaluateDailyCostAnomaly, minimumBaselineDays, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { AwsCostExplorerReport } from '../../../../../packages/providers/aws/cost-explorer.ts';
import { anomalyThresholdCurrencies, defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';

type CandidateState = 'ready' | 'estimated' | 'estimate_unknown' | 'missing' | 'amounts_missing' | 'adjustment';
type Day = AwsCostExplorerReport['days'][number];
type CurrencyDay = {date:string;amount:string;services:Map<string,string>};
type ServiceSummary = {
  present:number;
  comparable:number;
  anomalous:number;
  findings:Array<{service:string;assessment:DailyCostAnomaly}>;
};

export interface AwsCostExplorerUsageAssessment {
  date:string;
  candidateState:CandidateState;
  series:Array<{account:DailyCostAnomaly;services:ServiceSummary}>;
}

const currencies = new Set(anomalyThresholdCurrencies);
const lookbackMs = 28 * 86_400_000;

function usageDay(rows:Day[]):{state:'ready';partitions:Map<string,CurrencyDay>} | {state:Exclude<CandidateState,'ready'>} {
  if (rows.length!==1) return {state:'amounts_missing'};
  const day=rows[0]!;
  if (day.estimated===true) return {state:'estimated'};
  if (!Array.isArray(day.amounts) || (day.missingServices!==undefined && !Array.isArray(day.missingServices)))
    return {state:'amounts_missing'};
  if (day.estimated!==false) return {state:day.amounts.length || day.missingServices?.length ? 'estimate_unknown' : 'missing'};
  if (!day.amounts.length || day.missingServices?.length) return {state:'amounts_missing'};

  const partitions=new Map<string,CurrencyDay>();
  const seen=new Set<string>();
  for (const row of day.amounts) {
    // The provider normalizes tokens of at most 128 characters with an exponent of at most 100.
    if (!row || typeof row.service!=='string' || !row.service.trim() || !row.service.isWellFormed() ||
        /[\x00-\x1f\x7f]/.test(row.service) || seen.has(row.service) || !currencies.has(row.currency) ||
        typeof row.amount!=='string' || row.amount.length>230 || !/^-?\d+(?:\.\d+)?$/.test(row.amount))
      return {state:'amounts_missing'};
    seen.add(row.service);
    const amount=row.amount;
    if (amount.startsWith('-') && addDecimal(amount,'0')!=='0') return {state:'adjustment'};
    const partition=partitions.get(row.currency) ?? {date:day.date,amount:'0',services:new Map<string,string>()};
    partition.amount=addDecimal(partition.amount,amount);
    partition.services.set(row.service,amount);
    partitions.set(row.currency,partition);
  }
  return {state:'ready',partitions};
}

function assessServices(account:DailyCostAnomaly,days:CurrencyDay[]):ServiceSummary {
  const candidate=days.find(day=>day.date===account.date);
  const summary:ServiceSummary={present:candidate?.services.size ?? 0,comparable:0,anomalous:0,findings:[]};
  if (!candidate || days.length<=minimumBaselineDays) return summary;

  for (const service of candidate.services.keys()) {
    // Omitted service groups carry no observed amount, even on an otherwise eligible account day.
    if (!days.every(day=>day.services.has(service))) continue;
    const assessment=evaluateDailyCostAnomaly({
      date:account.date,currency:account.currency,...account.thresholds,
      samples:days.map(day=>({date:day.date,amount:day.services.get(service)!}))
    });
    if (assessment.kind==='unavailable') continue;
    summary.comparable++;
    if (assessment.kind!=='normal') summary.findings.push({service,assessment});
  }
  summary.anomalous=summary.findings.length;
  summary.findings.sort((a,b)=>{
    const difference=subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    if (difference!=='0') return difference.startsWith('-') ? -1 : 1;
    return a.service < b.service ? -1 : a.service > b.service ? 1 : 0;
  });
  summary.findings=summary.findings.slice(0,5);
  return summary;
}

/** Assess the Usage record type from one completed, service-grouped capture, in its native currencies. */
export function assessAwsCostExplorerUsage(report:AwsCostExplorerReport,date:string,
  thresholds:readonly (DailyCostAnomalyThresholds & {currency:string})[]=[]):AwsCostExplorerUsageAssessment|null {
  if (report.grouping!=='usage-service' || !awsCostExplorerDay(date) || !awsCostExplorerDay(report.from) ||
      !awsCostExplorerDay(report.to) || date<report.from || date>report.to) return null;

  const start=Date.parse(date)-lookbackMs;
  const window=report.days.filter(day=>awsCostExplorerDay(day?.date) && day.date>=report.from && day.date<=date && Date.parse(day.date)>=start);
  const histories=new Map<string,CurrencyDay[]>();
  const observedCurrencies=new Set<string>();
  let candidateState:CandidateState='missing';
  for (const [sampleDate,rows] of Map.groupBy(window,day=>day.date)) {
    for (const day of rows) {
      if (!Array.isArray(day.amounts)) continue;
      for (const row of day.amounts) if (row && currencies.has(row.currency)) observedCurrencies.add(row.currency);
    }
    const reading=usageDay(rows);
    if (sampleDate===date) candidateState=reading.state;
    if (reading.state!=='ready') continue;
    for (const [currency,partition] of reading.partitions) {
      const history=histories.get(currency) ?? [];
      history.push(partition);
      histories.set(currency,history);
    }
  }
  const series=[...observedCurrencies].sort().map(currency=>{
    const days=histories.get(currency) ?? [];
    const rule=thresholds.find(rule=>rule.currency===currency) ?? defaultCostAnomalyThresholds;
    const account=evaluateDailyCostAnomaly({date,currency,samples:days,...rule});
    return {account,services:assessServices(account,days)};
  });
  return {date,candidateState,series};
}
