import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { AwsCostExplorerReport } from '../../../../../packages/providers/aws/cost-explorer.ts';

export type Day = AwsCostExplorerReport['days'][number];
export type Grouping = AwsCostExplorerReport['grouping'];
export type CurrencyDay = {
  date:string;
  amount:string;
  services:Map<string,string>;
  usageTypes:Map<string,string>;
  unattributed:number;
};

const currencies=new Set(Intl.supportedValuesOf('currency'));
export function reportedCurrencies(day:Day):string[] {
  if (!Array.isArray(day?.amounts)) return [];
  return day.amounts.filter(row=>row && currencies.has(row.currency)).map(row=>row.currency);
}
export const awsCostExplorerUsageGrouping=(grouping:Grouping)=>grouping==='usage-service' || grouping==='usage-service-type';

export function validCostAmount(row:Day['amounts'][number]) {
  // AWS tokens have at most 128 characters and an exponent up to 100 before normalization.
  return row && currencies.has(row.currency) && typeof row.amount==='string' && row.amount.length<=230 &&
    /^-?\d+(?:\.\d+)?$/.test(row.amount);
}

const validGroupName=(value:unknown):value is string=>
  typeof value==='string' && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);

export function hasMissingGroupAmounts(day:Day) {
  return [day.missingServices,day.missingUsageTypes].some(groups=>groups!==undefined && (!Array.isArray(groups) || groups.length>0));
}

export function usageTypeIdentity(id:string):[string,string] {
  return JSON.parse(id); // Only called for keys created by partitionServiceAmounts.
}

/** One native-currency reading per UTC date. Blank usage types contribute to service and account totals. */
export function partitionServiceAmounts(day:Day,grouping:Grouping) {
  const partitions=new Map<string,CurrencyDay>();
  const seen=new Set<string>();
  const typed=grouping==='usage-service-type';
  let adjustment=false;
  if (!Array.isArray(day.amounts) || !day.amounts.length || hasMissingGroupAmounts(day)) return null;
  for (const row of day.amounts) {
    if (!validCostAmount(row) || !validGroupName(row.service) || !row.service.trim()) return null;
    if (typed ? !validGroupName(row.usageType) : row.usageType!==undefined) return null;
    const id=typed ? JSON.stringify([row.service,row.usageType]) : row.service;
    if (seen.has(id)) return null;
    seen.add(id);
    if (row.amount.startsWith('-') && addDecimal(row.amount,'0')!=='0') adjustment=true;
    const partition=partitions.get(row.currency) ?? {
      date:day.date,amount:'0',services:new Map<string,string>(),usageTypes:new Map<string,string>(),unattributed:0
    };
    partition.amount=addDecimal(partition.amount,row.amount);
    partition.services.set(row.service,addDecimal(partition.services.get(row.service) ?? '0',row.amount));
    if (typed) {
      if (row.usageType==='') partition.unattributed++;
      else partition.usageTypes.set(id,row.amount);
    }
    partitions.set(row.currency,partition);
  }
  return {partitions,adjustment};
}
