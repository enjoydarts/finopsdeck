import { awsCostExplorerDay, nextUtcDay } from '../../../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import { compareCostChanges, getCostChangeWindows, type CostChangePeriod, type CostChangeReading } from '../../../../../packages/pricing/src/cost-changes.ts';
import type { AwsCostExplorerReport } from '../../../../../packages/providers/aws/cost-explorer.ts';
import { hasMissingGroupAmounts, partitionServiceAmounts, reportedCurrencies, usageTypeIdentity, validCostAmount,
  type Day, type Grouping } from './aws-cost-explorer-partitions.ts';

type Comparison = ReturnType<typeof compareCostChanges>['comparisons'][number];
type AwsComparison = Comparison & {usageTypes?:Comparison['resources']};

type UnavailableReason = 'estimated' | 'estimateUnknown' | 'missing' | 'amountsMissing';

function emptyCoverage() {
  return {expected:0,observed:0,estimated:0,estimateUnknown:0,missing:0,amountsMissing:0,
    unavailable:[] as {date:string;reason:UnavailableReason}[]};
}

/** Compare one completed capture in its original currencies, using only days AWS marked non-estimated. */
export function compareAwsCostExplorerReport(report:AwsCostExplorerReport,period:CostChangePeriod) {
  if (!Array.isArray(report.days) || !awsCostExplorerDay(report.from) || !awsCostExplorerDay(report.to) || report.from>report.to) return null;
  const windows=getCostChangeWindows(period,new Date(nextUtcDay(report.to)));
  if (!windows) return null;

  const days=Map.groupBy(report.days.filter(day=>awsCostExplorerDay(day?.date)),day=>day.date);
  const currencies=new Set<string>();
  const readings:CostChangeReading[]=[];
  const coverage={current:emptyCoverage(),previous:emptyCoverage()};
  for (const side of ['previous','current'] as const) {
    const window=windows[side];
    const counts=coverage[side];
    for (let date=window.start;date<window.end;date=nextUtcDay(date)) {
      counts.expected++;
      const matches=date>=report.from && date<=report.to ? days.get(date) ?? [] : [];
      const [day]=matches;
      for (const row of matches) for (const currency of reportedCurrencies(row)) currencies.add(currency);
      let reason:UnavailableReason;
      if (!day) {
        reason='missing';
      } else if (matches.length!==1) {
        reason='amountsMissing';
      } else if (day.estimated===true) {
        reason='estimated';
      } else if (day.estimated!==false) {
        reason=day.amounts?.length || hasMissingGroupAmounts(day) ? 'estimateUnknown' : 'missing';
      } else {
        const eligible=dayReadings(report.grouping,day);
        if (eligible.length) {
          counts.observed++;
          readings.push(...eligible);
          continue;
        }
        reason='amountsMissing';
      }
      counts[reason]++;
      counts.unavailable.push({date,reason});
    }
  }
  const typed=report.grouping==='usage-service-type';
  if (typed) retainComparableGroups(readings);
  const comparison=compareCostChanges(windows,readings);
  const comparisons:AwsComparison[]=comparison.comparisons.map(row=>typed ? {
    ...row,usageTypes:row.resources,resources:{items:[],residual:{current:row.current,previous:row.previous,delta:row.delta}}
  } : row);
  const {gaps}=comparison;
  const incomplete=new Map(gaps.map(gap=>[gap.currency,gap]));
  for (const row of comparisons) currencies.delete(row.currency);
  return {windows,coverage,comparisons,gaps:[...currencies].sort().map(currency=>incomplete.get(currency) ??
    {currency,currentObservedDays:0,previousObservedDays:0})};
}

function dayReadings(grouping:Grouping,day:Day):CostChangeReading[] {
  const {date,amounts}=day;
  if (grouping==='total') {
    if (!Array.isArray(amounts) || amounts.length!==1 || hasMissingGroupAmounts(day)) return [];
    const amount=amounts[0]!;
    if (!validCostAmount(amount) || amount.service!==null || amount.usageType!==undefined) return [];
    return [{date,currency:amount.currency,amount:amount.amount,projects:[]}];
  }
  const result=partitionServiceAmounts(day,grouping);
  if (!result) return [];
  return Array.from(result.partitions,([currency,partition])=>({
    date,currency,amount:partition.amount,projects:[],
    services:Array.from(partition.services,([id,amount])=>({id,label:id,amount})),
    resources:Array.from(partition.usageTypes,([id,amount])=>({id,label:usageTypeIdentity(id).join(' / '),amount}))
  }));
}

/** A missing group has no observed cost. Leave its known amounts in the residual across both windows. */
function retainComparableGroups(readings:CostChangeReading[]) {
  for (const days of Map.groupBy(readings,day=>day.currency).values()) {
    for (const dimension of ['services','resources'] as const) {
      const occurrences=new Map<string,number>();
      for (const day of days) for (const {id} of day[dimension] ?? []) {
        occurrences.set(id,(occurrences.get(id) ?? 0)+1);
      }
      for (const day of days) day[dimension]=day[dimension]?.filter(({id})=>occurrences.get(id)===days.length);
    }
  }
}
