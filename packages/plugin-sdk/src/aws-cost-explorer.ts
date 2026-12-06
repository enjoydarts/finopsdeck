import { ProviderError } from './types.ts';

export const awsCostExplorerEndpoint = 'https://ce.us-east-1.amazonaws.com/';
const usdCentsPerRequest = 1;
export const awsCostExplorerMaxRequests = 3;
export const awsCostExplorerCostPerRequestUsd = (usdCentsPerRequest / 100).toFixed(2);
export const awsCostExplorerMaxCostUsd = (usdCentsPerRequest * awsCostExplorerMaxRequests / 100).toFixed(2);
export const awsCostExplorerMaxDays = 62;
export const awsCostExplorerUsageTypeMaxGroups = 1200;
export const awsCostExplorerUsageTypeMaxReportBytes = 128 * 1024;

export type AwsCostExplorerInput = {from:string;to:string;grouping:'total' | 'service' | 'usage-service' | 'usage-service-type'};

const dayMs = 86_400_000;

export function awsCostExplorerDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value;
}

export function nextUtcDay(date: string): string {
  return new Date(Date.parse(date) + dayMs).toISOString().slice(0,10);
}

export function awsCostExplorerInput(from: unknown, to: unknown, grouping: unknown, now: Date): AwsCostExplorerInput {
  if (!awsCostExplorerDay(from) || !awsCostExplorerDay(to) || !Number.isFinite(now.getTime())) {
    throw new ProviderError('invalid_timestamp');
  }
  const earliest = new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-13,1)).toISOString().slice(0,10);
  if (from < earliest || to < from || to >= now.toISOString().slice(0,10) ||
      Date.parse(to) - Date.parse(from) >= awsCostExplorerMaxDays * dayMs) {
    throw new ProviderError('invalid_timestamp');
  }
  if (grouping !== 'total' && grouping !== 'service' && grouping !== 'usage-service' && grouping !== 'usage-service-type') {
    throw new ProviderError('invalid_manifest');
  }
  return {from,to,grouping};
}

export function validAwsCostExplorerToken(token: unknown): token is string {
  return typeof token === 'string' && token.length > 0 && token.isWellFormed() && [...token].length <= 8192;
}

export function awsCostExplorerGroupKeys(grouping: AwsCostExplorerInput['grouping']): readonly string[] {
  if (grouping === 'total') return [];
  return grouping === 'usage-service-type' ? ['SERVICE','USAGE_TYPE'] : ['SERVICE'];
}

export function awsCostExplorerBody(input: AwsCostExplorerInput, now: Date, token?: string): string {
  const {from,to,grouping} = awsCostExplorerInput(input.from,input.to,input.grouping,now);
  if (token !== undefined && !validAwsCostExplorerToken(token)) throw new ProviderError('unsupported_cursor');
  const groupKeys = awsCostExplorerGroupKeys(grouping);
  const usageOnly = grouping === 'usage-service' || grouping === 'usage-service-type';
  return JSON.stringify({
    TimePeriod:{Start:from,End:nextUtcDay(to)}, Granularity:'DAILY', Metrics:['UnblendedCost'],
    ...(groupKeys.length ? {GroupBy:groupKeys.map(Key => ({Type:'DIMENSION',Key}))} : {}),
    ...(usageOnly ? {Filter:{Dimensions:{Key:'RECORD_TYPE',Values:['Usage']}}} : {}),
    NextPageToken:token
  });
}
