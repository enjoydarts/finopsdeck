import { decimal, utcCalendarMonth, instant, JsonNumber, object, ProviderError } from '../../plugin-sdk/src/index.ts';
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts';

import { dimensionId, nonnegative, headroom } from '../src/usage-quantities.ts'

function decode(row: Record<string, unknown>, ctx: ReadContext): RawMetric[] {
  if (
    typeof row.accountId !== 'string' ||
    !/^\d{12}$/.test(row.accountId) ||
    row.accountPlanType !== 'FREE' ||
    row.accountPlanStatus !== 'ACTIVE'
  )
    throw new ProviderError('invalid_response');
  let remainingSeconds: string | undefined;
  if (row.accountPlanExpirationDate !== undefined) {
    const raw = row.accountPlanExpirationDate;
    // AWS JSON 1.0 serializes timestamps as Unix seconds. CLI JSON renders them as RFC 3339.
    const expiry = raw instanceof JsonNumber ? Number(decimal(raw)) * 1000 : Date.parse(instant(raw));
    if (!Number.isSafeInteger(Math.trunc(expiry)) || expiry <= Date.parse(ctx.asOf)) throw new ProviderError('invalid_response');
    remainingSeconds = String(Math.floor((expiry - Date.parse(ctx.asOf)) / 1000));
  }
  const credits = object(row.accountPlanRemainingCredits);
  if (credits.unit !== 'USD' || !(credits.amount instanceof JsonNumber))
    throw new ProviderError('invalid_response');
  const value = decimal(credits.amount);
  if (value.startsWith('-')) throw new ProviderError('invalid_response');
  const points: RawMetric[] = [['free_plan_credits', value, { currency: 'USD' }]];
  if (remainingSeconds !== undefined) points.push(['plan_seconds_remaining',remainingSeconds]);
  return points;
}

export const awsAdapter: Adapter = { path: '/', auth: 'aws-freetier', responseFormat: 'aws-json', decode };

export function decodeFreeTierUsage(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (row.nextToken != null || !Array.isArray(row.freeTierUsages)) throw new ProviderError('invalid_response')
  const metrics: RawMetric[] = []
  const seen = new Set<string>()
  for (const entry of row.freeTierUsages) {
    const offer = object(entry)
    if (offer.unit == null || offer.service == null) continue
    // Operation, region, offer type and description can distinguish grants for the same usage type.
    const resourceId = dimensionId('free-tier',offer.service,offer.unit,...[
      offer.usageType,offer.operation,offer.region,offer.freeTierType,offer.description
    ].map(value => value == null || value === '' ? '-' : typeof value === 'string' ? '+' + value : value))
    if (seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    const details = {...utcCalendarMonth(ctx.asOf),resourceId,coverage:'resource' as const}
    const used = offer.actualUsageAmount == null ? undefined : nonnegative(offer.actualUsageAmount)
    const limit = offer.limit == null ? undefined : nonnegative(offer.limit)
    if (used !== undefined) metrics.push(['free_tier_used',used,details])
    if (limit !== undefined) metrics.push(['free_tier_limit',limit,details])
    if (limit !== undefined && used !== undefined) metrics.push(['free_tier_remaining',headroom(limit,used),details])
    if (offer.forecastedUsageAmount != null) metrics.push(['free_tier_forecast',nonnegative(offer.forecastedUsageAmount),{...details,quality:'estimated'}])
  }
  return metrics
}
