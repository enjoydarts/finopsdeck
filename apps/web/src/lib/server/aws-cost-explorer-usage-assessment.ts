import { awsCostExplorerDay } from '../../../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import { evaluateDailyCostAnomaly, minimumBaselineDays, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { AwsCostExplorerReport } from '../../../../../packages/providers/aws/cost-explorer.ts';
import { defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { awsCostExplorerUsageGrouping, hasMissingGroupAmounts, partitionServiceAmounts, reportedCurrencies, usageTypeIdentity,
  type CurrencyDay, type Day, type Grouping } from './aws-cost-explorer-partitions.ts';

type CandidateState = 'ready' | 'estimated' | 'estimate_unknown' | 'missing' | 'amounts_missing' | 'adjustment';
type GroupSummary<Group> = {
  present:number;
  comparable:number;
  anomalous:number;
  findings:Array<Group & {assessment:DailyCostAnomaly}>;
};

export interface AwsCostExplorerUsageAssessment {
  date:string;
  candidateState:CandidateState;
  series:Array<{
    account:DailyCostAnomaly;
    services:GroupSummary<{service:string}>;
    usageTypes?:GroupSummary<{service:string;usageType:string}> & {unattributed:number};
  }>;
}

const lookbackMs = 28 * 86_400_000;

function usageDay(rows:Day[],grouping:Grouping):{state:'ready';partitions:Map<string,CurrencyDay>} | {state:Exclude<CandidateState,'ready'>} {
  if (rows.length!==1) return {state:'amounts_missing'};
  const day=rows[0]!;
  if (day.estimated===true) return {state:'estimated'};
  if (!Array.isArray(day.amounts)) return {state:'amounts_missing'};
  if (day.estimated!==false) return {state:day.amounts.length || hasMissingGroupAmounts(day) ? 'estimate_unknown' : 'missing'};
  const grouped=partitionServiceAmounts(day,grouping);
  if (!grouped) return {state:'amounts_missing'};
  return grouped.adjustment ? {state:'adjustment'} : {state:'ready',partitions:grouped.partitions};
}

function assessGroups(account:DailyCostAnomaly,days:CurrencyDay[],candidate:CurrencyDay|undefined,dimension:'services'|'usageTypes',
  requireCompleteHistory=false) {
  const findings:Array<{id:string;assessment:DailyCostAnomaly}>=[];
  const summary={present:candidate?.[dimension].size ?? 0,comparable:0,anomalous:0,findings};
  if (!candidate || days.length<=minimumBaselineDays) return summary;
  for (const id of candidate[dimension].keys()) {
    if (requireCompleteHistory && !days.every(day=>day[dimension].has(id))) continue;
    const samples=days.map(day=>({date:day.date,amount:day[dimension].get(id) ?? null}));
    const assessment=evaluateDailyCostAnomaly({date:account.date,currency:account.currency,...account.thresholds,samples});
    if (assessment.kind==='unavailable') continue;
    summary.comparable++;
    if (assessment.kind!=='normal') findings.push({id,assessment});
  }
  summary.anomalous=findings.length;
  findings.sort((a,b)=>{
    const difference=subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    if (difference!=='0') return difference.startsWith('-') ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  summary.findings=findings.slice(0,5);
  return summary;
}

/** Assess the Usage record type from one completed, service-grouped capture, in its native currencies. */
export function assessAwsCostExplorerUsage(report:AwsCostExplorerReport,date:string,
  thresholds:readonly (DailyCostAnomalyThresholds & {currency:string})[]=[]):AwsCostExplorerUsageAssessment|null {
  if (!Array.isArray(report.days) || !awsCostExplorerUsageGrouping(report.grouping) || !awsCostExplorerDay(date) || !awsCostExplorerDay(report.from) ||
      !awsCostExplorerDay(report.to) || date<report.from || date>report.to) return null;

  const start=Date.parse(date)-lookbackMs;
  const window=report.days.filter(day=>awsCostExplorerDay(day?.date) && day.date>=report.from && day.date<=date && Date.parse(day.date)>=start);
  const histories=new Map<string,CurrencyDay[]>();
  const observedCurrencies=new Set<string>();
  let candidateState:CandidateState='missing';
  for (const [sampleDate,rows] of Map.groupBy(window,day=>day.date)) {
    for (const day of rows) for (const currency of reportedCurrencies(day)) observedCurrencies.add(currency);
    const reading=usageDay(rows,report.grouping);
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
    const candidate=days.find(day=>day.date===account.date);
    const serviceSummary=assessGroups(account,days,candidate,'services',report.grouping==='usage-service');
    const services={...serviceSummary,findings:serviceSummary.findings.map(({id,assessment})=>({service:id,assessment}))};
    if (report.grouping!=='usage-service-type') return {account,services};
    const summary=assessGroups(account,days,candidate,'usageTypes');
    const findings=summary.findings.map(({id,assessment})=>{
      const [service,usageType]=usageTypeIdentity(id);
      return {service,usageType,assessment};
    });
    return {account,services,usageTypes:{...summary,unattributed:candidate?.unattributed ?? 0,findings}};
  });
  return {date,candidateState,series};
}
