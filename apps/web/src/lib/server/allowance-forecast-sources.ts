export const allowanceForecastProviders = ['turso','resend','hostinger'] as const;
export const tursoAllowanceQuotaSource = 'turso.organization.subscription-limits';
const tursoDocumentation = 'https://docs.turso.tech/help/usage-and-billing';
const account = /^account$/;
const turso = {providerId:'turso',scope:'account',scopePattern:account,source:tursoAllowanceQuotaSource,
  sourceRef:tursoDocumentation} as const;

export const allowanceForecastRules = [
  {...turso,metricId:'turso.organization_rows_read',unit:'rows'},
  {...turso,metricId:'turso.organization_rows_written',unit:'rows'},
  {...turso,metricId:'turso.organization_bytes_synced',unit:'bytes'},
  {providerId:'resend',metricId:'resend.monthly_emails',unit:'emails',scope:'account',scopePattern:account,
    source:'resend.team.usage',sourceRef:'https://resend.com/docs/api-reference/usage/retrieve-usage'},
  {providerId:'hostinger',metricId:'hostinger.reach_emails_used',unit:'emails',scope:'resource',
    scopePattern:/^reach-order\/[1-9]\d{0,18}$/,source:'hostinger.reach.limits',
    sourceRef:'https://docs.hostinger.com/api-reference/endpoints/reach/profiles/get-remaining-plan-limits.md'}
] as const;

export const cloudflareWorkersAllowancePricingUrl = 'https://developers.cloudflare.com/workers/platform/pricing/';
const cloudflarePaid = {providerId:'cloudflare',scope:'account',scopePattern:account,
  sourceRef:'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/'} as const;
const workersPricing={...cloudflarePaid,priceSource:cloudflareWorkersAllowancePricingUrl} as const;
const d1Pricing={...cloudflarePaid,priceSource:'https://developers.cloudflare.com/d1/platform/pricing/'} as const;
const kvPricing={...cloudflarePaid,priceSource:'https://developers.cloudflare.com/kv/platform/pricing/'} as const;
export const cloudflareWorkersAllowanceForecastRules = [
  {...workersPricing,metricId:'cloudflare.workers_standard_metered_requests',unit:'requests',
    source:'cloudflare.workers-paid.requests',usdPerMillion:'0.30'},
  {...workersPricing,metricId:'cloudflare.workers_standard_metered_cpu_ms',unit:'ms',
    source:'cloudflare.workers-paid.cpu_ms',usdPerMillion:'0.02'},
  {...d1Pricing,metricId:'cloudflare.d1_metered_rows_read',unit:'rows',
    source:'cloudflare.workers-paid.d1.rows_read',usdPerMillion:'0.001'},
  {...d1Pricing,metricId:'cloudflare.d1_metered_rows_written',unit:'rows',
    source:'cloudflare.workers-paid.d1.rows_written',usdPerMillion:'1'},
  {...kvPricing,metricId:'cloudflare.kv_metered_keys_read',unit:'count',
    source:'cloudflare.workers-paid.kv.keys_read',usdPerMillion:'0.50'},
  {...kvPricing,metricId:'cloudflare.kv_metered_keys_written',unit:'count',
    source:'cloudflare.workers-paid.kv.keys_written',usdPerMillion:'5'},
  {...kvPricing,metricId:'cloudflare.kv_metered_keys_deleted',unit:'count',
    source:'cloudflare.workers-paid.kv.keys_deleted',usdPerMillion:'5'},
  {...kvPricing,metricId:'cloudflare.kv_metered_list_requests',unit:'requests',
    source:'cloudflare.workers-paid.kv.list_requests',usdPerMillion:'5'}
] as const;

export function allowanceForecastRuleForMetric(metricId:string) {
  return allowanceForecastRules.find(rule=>rule.metricId === metricId);
}

export const allowanceInteger = /^(?:0|[1-9]\d*)$/;
// Matches the metric predicate of the two partial indexes in migration 0079.
export const allowanceForecastMetricKeysSql = allowanceForecastRules.map(rule=>`'${rule.metricId}'`).join(',');

// Apply only to provider-reported, finite, precise UTC calendar-month allowances.
export const currentAllowanceWindow = `q.kind='included' AND q.currency='' AND q.window_type='calendar' AND q.window_cadence='month'
  AND q.origin='provider' AND q.limit_kind='finite' AND q.used IS NOT NULL AND q.quality='actual' AND q.coverage='complete'
  AND q.timezone='UTC' AND q.used<>'' AND q.used NOT GLOB '*[^0-9]*' AND q.used NOT GLOB '0?*'
  AND q.quota_limit<>'' AND q.quota_limit NOT GLOB '*[^0-9]*' AND q.quota_limit NOT GLOB '0?*'`;

// A more recent row in the same series can have a changed or unknown reset. Even though its window ID
// differs, it supersedes the prior forecast evidence and breaks continuity when exact bounds return.
export function hasNewerAllowanceWindow(through:string) {
  return `EXISTS (SELECT 1 FROM quota_windows later INDEXED BY forecast_monthly_quota_series
    WHERE later.connection_id=q.connection_id AND later.scope=q.scope AND later.scope_id=q.scope_id
      AND later.metric_key=q.metric_key AND later.metric_key IN (${allowanceForecastMetricKeysSql})
      AND later.kind='included' AND later.window_type='calendar' AND later.window_cadence='month' AND later.origin='provider'
      AND later.unit=q.unit AND later.currency=q.currency AND later.observed_at>q.observed_at AND later.observed_at<=${through})`;
}
