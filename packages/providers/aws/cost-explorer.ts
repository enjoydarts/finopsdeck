import {
  awsCostExplorerDay, awsCostExplorerInput, awsCostExplorerMaxRequests, nextUtcDay, validAwsCostExplorerToken,
  type AwsCostExplorerInput
} from '../../plugin-sdk/src/aws-cost-explorer.ts';
import { fetchAwsCostExplorerPage } from '../../plugin-sdk/src/http.ts';
import { ProviderError } from '../../plugin-sdk/src/types.ts';
import { currency, decimal, object } from '../../plugin-sdk/src/validation.ts';

export {
  awsCostExplorerCostPerRequestUsd, awsCostExplorerInput, awsCostExplorerMaxCostUsd, awsCostExplorerMaxDays, awsCostExplorerMaxRequests,
  type AwsCostExplorerInput
} from '../../plugin-sdk/src/aws-cost-explorer.ts';

type Amount = {service:string | null;amount:string;currency:string};
type Day = {date:string;estimated:boolean | null;amounts:readonly Amount[];missingServices?:readonly string[]};
export type AwsCostExplorerReport = AwsCostExplorerInput & {requestCount:number;days:readonly Day[]};

type DayValues = {estimated:boolean | null;amounts:Map<string | null,Amount | undefined>};

function requireResponse(condition: unknown): asserts condition {
  if (!condition) throw new ProviderError('invalid_response');
}

function parseAmount(metrics: unknown, service: string | null): Amount | undefined {
  if (metrics === undefined) return undefined;
  const map = object(metrics);
  if (!Object.keys(map).length) return undefined;
  requireResponse(Object.keys(map).length === 1);
  const cost = object(map.UnblendedCost);
  requireResponse(cost.Amount === undefined || typeof cost.Amount === 'string');
  const amount = cost.Amount === undefined ? undefined : decimal(cost.Amount);
  const unit = cost.Unit === undefined ? undefined : currency(cost.Unit);
  if (amount === undefined || unit === undefined) return undefined;
  return {service,amount,currency:unit};
}

function readDayAmounts(row: Record<string,unknown>, grouping: AwsCostExplorerInput['grouping'], values: DayValues) {
  if (grouping === 'total') {
    requireResponse(row.Groups === undefined || Array.isArray(row.Groups) && !row.Groups.length);
    requireResponse(!values.amounts.has(null));
    values.amounts.set(null,parseAmount(row.Total,null));
    return;
  }
  requireResponse(row.Total === undefined || !Object.keys(object(row.Total)).length);
  if (row.Groups === undefined) return;
  requireResponse(Array.isArray(row.Groups));
  for (const entry of row.Groups) {
    const group = object(entry);
    requireResponse(Array.isArray(group.Keys) && group.Keys.length === 1);
    const service = group.Keys[0];
    requireResponse(typeof service === 'string' && service.trim() && service.isWellFormed() &&
      !/[\x00-\x1f\x7f]/.test(service) && !values.amounts.has(service));
    values.amounts.set(service,parseAmount(group.Metrics,service));
  }
}

function readPageDates(payload: Record<string,unknown>, input: AwsCostExplorerInput, days: Map<string,DayValues>) {
  if (payload.GroupDefinitions !== undefined) {
    const definitions = payload.GroupDefinitions;
    requireResponse(Array.isArray(definitions) && definitions.length === (input.grouping === 'service' ? 1 : 0));
    if (definitions.length) {
      const definition = object(definitions[0]);
      requireResponse(definition.Type === 'DIMENSION' && definition.Key === 'SERVICE');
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
    const values = days.get(date) ?? {estimated,amounts:new Map()};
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
    if (payload.NextPageToken === undefined) {
      const result: Day[] = [];
      for (let date = query.from; date <= query.to; date = nextUtcDay(date)) {
        const values = days.get(date);
        const amounts: Amount[] = [];
        const missingServices: string[] = [];
        for (const [service,amount] of values?.amounts ?? []) {
          if (amount !== undefined) amounts.push(amount);
          else if (service !== null) missingServices.push(service);
        }
        result.push({date,estimated:values?.estimated ?? null,amounts,...(missingServices.length ? {missingServices} : {})});
      }
      return {...query,requestCount,days:result};
    }
    requireResponse(validAwsCostExplorerToken(payload.NextPageToken) && !seen.has(payload.NextPageToken));
    token = payload.NextPageToken;
    seen.add(token);
  }
  throw new ProviderError('response_too_large');
}
