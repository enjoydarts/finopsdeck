import { awsCostExplorerDay, nextUtcDay } from '../../../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import { compareCostChanges, getCostChangeWindows, type CostChangePeriod, type CostChangeReading } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { AwsCostExplorerReport } from '../../../../../packages/providers/aws/cost-explorer.ts';

type UnavailableReason = 'estimated' | 'estimateUnknown' | 'missing' | 'amountsMissing';

function emptyCoverage() {
  return {expected:0,observed:0,estimated:0,estimateUnknown:0,missing:0,amountsMissing:0,
    unavailable:[] as {date:string;reason:UnavailableReason}[]};
}

/** Compare one completed capture in its original currencies, using only days AWS marked non-estimated. */
export function compareAwsCostExplorerReport(report:AwsCostExplorerReport,period:CostChangePeriod) {
  if (!awsCostExplorerDay(report.from) || !awsCostExplorerDay(report.to) || report.from>report.to) return null;
  const windows=getCostChangeWindows(period,new Date(nextUtcDay(report.to)));
  if (!windows) return null;

  const days=Map.groupBy(report.days,day=>day.date);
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
      for (const row of matches) for (const amount of row.amounts) currencies.add(amount.currency);
      let reason:UnavailableReason;
      if (!day) {
        reason='missing';
      } else if (matches.length!==1) {
        reason='amountsMissing';
      } else if (day.estimated===true) {
        reason='estimated';
      } else if (day.estimated!==false) {
        reason=day.amounts.length || day.missingServices?.length ? 'estimateUnknown' : 'missing';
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
  const {comparisons,gaps}=compareCostChanges(windows,readings);
  const incomplete=new Map(gaps.map(gap=>[gap.currency,gap]));
  for (const row of comparisons) currencies.delete(row.currency);
  return {windows,coverage,comparisons,gaps:[...currencies].sort().map(currency=>incomplete.get(currency) ??
    {currency,currentObservedDays:0,previousObservedDays:0})};
}

function dayReadings(grouping:AwsCostExplorerReport['grouping'],day:AwsCostExplorerReport['days'][number]):CostChangeReading[] {
  const {amounts,date}=day;
  if (!amounts.length || day.missingServices?.length) return [];
  if (grouping==='total') {
    const [amount]=amounts;
    if (amounts.length!==1 || amount?.service!==null) return [];
    return [{date,currency:amount.currency,amount:amount.amount,projects:[]}];
  }
  const labels=new Set<string>();
  const currencies=new Map<string,{amount:string;services:{id:string;label:string;amount:string}[]}>();
  for (const row of amounts) {
    if (!row.service || labels.has(row.service)) return [];
    labels.add(row.service);
    const partition=currencies.get(row.currency) ?? {amount:'0',services:[]};
    partition.amount=addDecimal(partition.amount,row.amount);
    partition.services.push({id:row.service,label:row.service,amount:row.amount});
    currencies.set(row.currency,partition);
  }
  return Array.from(currencies,([currency,partition])=>({date,currency,...partition,projects:[]}));
}
