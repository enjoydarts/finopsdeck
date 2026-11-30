import {
  createProviderHttp, instant, JsonNumber, object, ProviderError, utcCalendarMonth, validateCredentials,
  type CollectionPage, type CollectionResource, type CollectionSource, type Manifest
} from '../../plugin-sdk/src/index.ts';
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts';
import { observations } from '../src/observations.ts';
import { headroom, nonnegative } from '../src/usage-quantities.ts';

function quantity(value: unknown): string {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response');
  return nonnegative(value);
}

function decode(row: Record<string, unknown>, ctx: ReadContext): RawMetric[] {
  const {accountId, accountPlanType, accountPlanStatus} = row;
  if (typeof accountId !== 'string' || !/^\d{12}$/.test(accountId) ||
      (accountPlanType !== 'FREE' && accountPlanType !== 'PAID') ||
      (accountPlanStatus !== 'ACTIVE' && accountPlanStatus !== 'NOT_STARTED' && accountPlanStatus !== 'EXPIRED')) {
    throw new ProviderError('invalid_response');
  }
  if (accountPlanType !== 'FREE' || accountPlanStatus !== 'ACTIVE') return [];

  const points: RawMetric[] = [];
  if (row.accountPlanRemainingCredits != null) {
    const credits = object(row.accountPlanRemainingCredits);
    if (credits.unit !== 'USD') throw new ProviderError('invalid_response');
    points.push(['free_plan_credits', quantity(credits.amount), {currency:'USD'}]);
  }
  if (row.accountPlanExpirationDate != null) {
    // The Free Tier service model overrides the AWS JSON default with an ISO 8601 timestamp.
    const remaining = Date.parse(instant(row.accountPlanExpirationDate)) - Date.parse(ctx.asOf);
    if (remaining <= 0) throw new ProviderError('invalid_response');
    points.push(['plan_seconds_remaining', String(Math.floor(remaining / 1000))]);
  }
  return points;
}

export const awsAdapter: Adapter = {path:'/', auth:'aws-freetier', responseFormat:'aws-json', allowEmpty:true, decode};

function offerText(value: unknown): string {
  if (value == null) return '';
  if (typeof value !== 'string' || !value.isWellFormed() || [...value].length > 1024) {
    throw new ProviderError('invalid_response');
  }
  return value;
}

function decodeOffers(offers: unknown[], ctx: ReadContext) {
  const metrics: RawMetric[] = [];
  const resources = new Map<string,CollectionResource>();
  const period = utcCalendarMonth(ctx.asOf);
  let completeInventory = true;
  for (const entry of offers) {
    const offer = object(entry);
    const service = offerText(offer.service);
    const unit = offerText(offer.unit);
    if (!service.trim() || !unit.trim()) {
      completeInventory = false;
      continue;
    }
    const dimensions = [offer.usageType, offer.operation, offer.region, offer.freeTierType, offer.description].map(offerText);
    // Preserve existing offer IDs, including the distinction between absence and a literal "-".
    const resourceId = ['free-tier', ...[service, unit, ...dimensions.map(v => v ? '+' + v : '-')].map(encodeURIComponent)].join('/');
    if (resources.has(resourceId)) throw new ProviderError('invalid_response');
    const name = [service, unit, ...dimensions.filter(Boolean)].join(' / ').replace(/[\x00-\x1f\x7f]/g, ' ');
    resources.set(resourceId,{id:resourceId,name});

    const details = {...period, resourceId, coverage:'resource' as const};
    const used = offer.actualUsageAmount == null ? undefined : quantity(offer.actualUsageAmount);
    const limit = offer.limit == null ? undefined : quantity(offer.limit);
    // AWS estimates month-to-date and month-end amounts up to three times daily.
    const estimate = {...details, quality:'estimated' as const};
    if (used !== undefined) metrics.push(['free_tier_used', used, estimate]);
    if (limit !== undefined) metrics.push(['free_tier_limit', limit, details]);
    if (limit !== undefined && used !== undefined) metrics.push(['free_tier_remaining', headroom(limit,used), estimate]);
    if (offer.forecastedUsageAmount != null) {
      metrics.push(['free_tier_forecast', quantity(offer.forecastedUsageAmount), estimate]);
    }
  }
  return {metrics, resources:completeInventory ? [...resources.values()] : undefined};
}

const planMetrics = ['aws.free_plan_credits','aws.plan_seconds_remaining'];
const offerMetrics = ['aws.free_tier_used','aws.free_tier_limit','aws.free_tier_remaining','aws.free_tier_forecast'];

export async function collectAwsFreeTier(
  manifest: Manifest, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch
): Promise<CollectionPage> {
  validateCredentials(manifest,credentials);
  const ctx: ReadContext = {manifest, asOf:instant(asOf,true), resourceId:'account'};
  async function readPlan(): Promise<CollectionPage> {
    const http = createProviderHttp(manifest,awsAdapter,credentials,fetcher,undefined,ctx.asOf);
    const metrics = decode(object(await http.get()),ctx);
    return {observations:metrics.length ? observations(ctx,metrics) : [], refreshMetricIds:planMetrics};
  }
  async function readOffers(): Promise<CollectionPage> {
    const offers: unknown[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    for (let i = 1; i < manifest.jobs[0]!.maxRequests; i++) {
      const http = createProviderHttp(manifest,{
        path:'/',auth:'aws-freetier',responseFormat:'aws-json',awsOperation:'GetFreeTierUsage',awsNextToken:token
      },credentials,fetcher,undefined,ctx.asOf);
      const page = object(await http.get());
      if (!Array.isArray(page.freeTierUsages) || page.freeTierUsages.length > 1000) throw new ProviderError('invalid_response');
      offers.push(...page.freeTierUsages);
      if (page.nextToken == null) {
        const {metrics,resources} = decodeOffers(offers,ctx);
        return {observations:metrics.length ? observations(ctx,metrics) : [],
          ...(resources !== undefined ? {resources,refreshMetricIds:offerMetrics} : {})};
      }
      if (typeof page.nextToken !== 'string' || !page.nextToken.length || [...page.nextToken].length > 8192 ||
          seen.has(page.nextToken)) throw new ProviderError('invalid_response');
      token = page.nextToken;
      seen.add(token);
    }
    throw new ProviderError('response_too_large');
  }

  const results = await Promise.allSettled([readPlan(),readOffers()]);
  const ids = ['account_plan','free_tier_usage'] as const;
  const points: CollectionPage['observations'][number][] = [];
  const sources: CollectionSource[] = [];
  const refreshMetricIds: string[] = [];
  let resources: CollectionPage['resources'];
  let failure: ProviderError | undefined;
  let retryAt = 0;
  for (const [index,result] of results.entries()) {
    const id = ids[index]!;
    if (result.status === 'rejected') {
      const error = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error');
      sources.push({id,status:'unavailable',error:error.code});
      if (!failure || error.code === 'rate_limited') failure = error;
      retryAt = Math.max(retryAt,error.retryAt ?? 0);
      continue;
    }
    const report = result.value;
    sources.push({id,status:report.observations.length ? 'available' : 'no_data'});
    points.push(...report.observations);
    refreshMetricIds.push(...(report.refreshMetricIds ?? []));
    if (report.resources !== undefined) resources = report.resources;
  }
  if (failure && results.every(r => r.status === 'rejected')) {
    throw new ProviderError(failure.code,retryAt || undefined);
  }
  return {observations:points,sources,refreshMetricIds,...(resources !== undefined ? {resources} : {}),
    ...(failure ? {error:failure.code} : {}),...(retryAt ? {retryAt} : {})};
}
