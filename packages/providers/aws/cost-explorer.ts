import {
  awsCostExplorerDay, awsCostExplorerGroupKeys, awsCostExplorerInput, awsCostExplorerMaxRequests,
  awsCostExplorerUsageTypeMaxGroups, nextUtcDay, validAwsCostExplorerToken,
  type AwsCostExplorerInput
} from '../../plugin-sdk/src/aws-cost-explorer.ts';
import { fetchAwsCostExplorerPage } from '../../plugin-sdk/src/http.ts';
import { ProviderError } from '../../plugin-sdk/src/types.ts';
import { currency, decimal, object } from '../../plugin-sdk/src/validation.ts';

export {
  awsCostExplorerCostPerRequestUsd, awsCostExplorerInput, awsCostExplorerMaxCostUsd, awsCostExplorerMaxDays, awsCostExplorerMaxRequests,
  awsCostExplorerUsageTypeMaxGroups, awsCostExplorerUsageTypeMaxReportBytes,
  type AwsCostExplorerInput
} from '../../plugin-sdk/src/aws-cost-explorer.ts';

type Group = {service:string | null;usageType?:string};
type Cost = {amount:string;currency:string};
type Amount = Group & Cost;
type UsageTypeGroup = {service:string;usageType:string};
type Day = {date:string;estimated:boolean | null;amounts:readonly Amount[];missingServices?:readonly string[];
  missingUsageTypes?:readonly UsageTypeGroup[]};
export type AwsCostExplorerReport = AwsCostExplorerInput & {requestCount:number;days:readonly Day[]};

type DayValues = {estimated:boolean | null;cells:Map<string | null,Group & {cost:Cost | undefined}>};

function requireResponse(condition: unknown): asserts condition {
  if (!condition) throw new ProviderError('invalid_response');
}

function parseAmount(metrics: unknown): Cost | undefined {
  if (metrics === undefined) return undefined;
  const map = object(metrics);
  if (!Object.keys(map).length) return undefined;
  requireResponse(Object.keys(map).length === 1);
  const cost = object(map.UnblendedCost);
  requireResponse(cost.Amount === undefined || typeof cost.Amount === 'string');
  const amount = cost.Amount === undefined ? undefined : decimal(cost.Amount);
  const unit = cost.Unit === undefined ? undefined : currency(cost.Unit);
  if (amount === undefined || unit === undefined) return undefined;
  return {amount,currency:unit};
}

function validDimension(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
}

function readDayAmounts(row: Record<string,unknown>, grouping: AwsCostExplorerInput['grouping'], values: DayValues) {
  if (grouping === 'total') {
    requireResponse(row.Groups === undefined || Array.isArray(row.Groups) && !row.Groups.length);
    requireResponse(!values.cells.has(null));
    values.cells.set(null,{service:null,cost:parseAmount(row.Total)});
    return;
  }
  requireResponse(row.Total === undefined || !Object.keys(object(row.Total)).length);
  if (row.Groups === undefined) return;
  requireResponse(Array.isArray(row.Groups));
  const withUsageType = grouping === 'usage-service-type';
  for (const entry of row.Groups) {
    const group = object(entry);
    requireResponse(Array.isArray(group.Keys) && group.Keys.length === (withUsageType ? 2 : 1));
    const [service,usageType] = group.Keys;
    requireResponse(validDimension(service) && service.trim());
    if (withUsageType) requireResponse(validDimension(usageType));
    const key = JSON.stringify(group.Keys);
    requireResponse(!values.cells.has(key));
    values.cells.set(key,{service,...(withUsageType ? {usageType} : {}),cost:parseAmount(group.Metrics)});
  }
}

function readPageDates(payload: Record<string,unknown>, input: AwsCostExplorerInput, days: Map<string,DayValues>) {
  if (payload.GroupDefinitions !== undefined) {
    const definitions = payload.GroupDefinitions;
    const keys = awsCostExplorerGroupKeys(input.grouping);
    requireResponse(Array.isArray(definitions) && definitions.length === keys.length);
    for (const [index,key] of keys.entries()) {
      const definition = object(definitions[index]);
      requireResponse(definition.Type === 'DIMENSION' && definition.Key === key);
    }
  }
  requireResponse(Array.isArray(payload.ResultsByTime));
  const datesOnPage = new Set<string>();
  for (const result of payload.ResultsByTime) {
    const row = object(result);
    const period = object(row.TimePeriod);
    const date = period.Start;
    requireResponse(awsCostExplorerDay(date) && date >= input.from && date <= input.to && period.End === nextUtcDay(date));
    requireResponse(!datesOnPage.has(date));
    datesOnPage.add(date);
    requireResponse(row.Estimated === undefined || typeof row.Estimated === 'boolean');
    const estimated = row.Estimated ?? null;
    const values = days.get(date) ?? {estimated,cells:new Map()};
    requireResponse(estimated === values.estimated);
    readDayAmounts(row,input.grouping,values);
    days.set(date,values);
  }
}

export async function readAwsCostExplorer(credentials: Record<string,string>, input: AwsCostExplorerInput,
  opts: {now:Date;signal?:AbortSignal;fetcher?:typeof fetch}): Promise<AwsCostExplorerReport> {
  const query = awsCostExplorerInput(input.from,input.to,input.grouping,opts.now);
  const days = new Map<string,DayValues>();
  const seen = new Set<string>();
  let token: string | undefined;
  for (let requestCount = 1; requestCount <= awsCostExplorerMaxRequests; requestCount++) {
    const payload = object(await fetchAwsCostExplorerPage(credentials,query,opts.now,token,opts.fetcher ?? fetch,opts.signal));
    readPageDates(payload,query,days);
    if (query.grouping === 'usage-service-type') {
      let groupCount = 0;
      for (const day of days.values()) groupCount += day.cells.size;
      if (groupCount > awsCostExplorerUsageTypeMaxGroups) throw new ProviderError('response_too_large');
    }
    if (payload.NextPageToken === undefined) {
      const result: Day[] = [];
      for (let date = query.from; date <= query.to; date = nextUtcDay(date)) {
        const values = days.get(date);
        const amounts: Amount[] = [];
        const missingServices: string[] = [];
        const missingUsageTypes: UsageTypeGroup[] = [];
        for (const {cost,...group} of values?.cells.values() ?? []) {
          if (cost) amounts.push({...group,...cost});
          else if (group.service !== null) {
            if (group.usageType === undefined) missingServices.push(group.service);
            else missingUsageTypes.push({service:group.service,usageType:group.usageType});
          }
        }
        result.push({date,estimated:values?.estimated ?? null,amounts,
          ...(missingServices.length ? {missingServices} : {}),...(missingUsageTypes.length ? {missingUsageTypes} : {})});
      }
      return {...query,requestCount,days:result};
    }
    requireResponse(validAwsCostExplorerToken(payload.NextPageToken) && !seen.has(payload.NextPageToken));
    token = payload.NextPageToken;
    seen.add(token);
  }
  throw new ProviderError('response_too_large');
}
