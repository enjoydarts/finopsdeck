import { decimal, instant, JsonNumber, object, ProviderError } from '../../plugin-sdk/src/index.ts';
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts';

function decode(row: Record<string, unknown>, ctx: ReadContext): RawMetric[] {
  if (
    typeof row.accountId !== 'string' ||
    !/^\d{12}$/.test(row.accountId) ||
    row.accountPlanType !== 'FREE' ||
    row.accountPlanStatus !== 'ACTIVE'
  )
    throw new ProviderError('invalid_response');
  if (
    row.accountPlanExpirationDate !== undefined &&
    Date.parse(instant(row.accountPlanExpirationDate)) <= Date.parse(ctx.asOf)
  ) {
    throw new ProviderError('invalid_response');
  }
  const credits = object(row.accountPlanRemainingCredits);
  if (credits.unit !== 'USD' || !(credits.amount instanceof JsonNumber))
    throw new ProviderError('invalid_response');
  const value = decimal(credits.amount);
  if (value.startsWith('-')) throw new ProviderError('invalid_response');
  return [['free_plan_credits', value, { currency: 'USD' }]];
}

export const awsAdapter: Adapter = { path: '/', auth: 'aws-freetier', responseFormat: 'aws-json', decode };
