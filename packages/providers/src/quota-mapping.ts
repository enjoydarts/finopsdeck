import {limitIds as aimlapiLimits} from '../aimlapi/definition.ts';
import { combineDecimals, decimal, instant, utcCalendarMonth } from '../../plugin-sdk/src/index.ts';
import { apifyMeters, apifyUsedKey } from '../apify/adapter.ts';
import { civoQuotaFields } from '../civo/definition.ts';
import { capFields as nanoCaps } from '../nanogpt/definition.ts';
import { nanoQuotaPeriod } from '../nanogpt/data.ts';
import { resendQuotas } from '../resend/definition.ts';
import { projectCaps } from '../moonshot/definition.ts';
import { moonshotReportingDay } from '../../plugin-sdk/src/ai-account-reads.ts';
import { normalizeQuotaWindow, type QuotaWindow } from '../../plugin-sdk/src/quota.ts';
import { ProviderError, type ProviderObservation, type Unit } from '../../plugin-sdk/src/types.ts';
import { upstashIndexProducts } from './upstash-index-resources.ts';

interface Rule {
  used: string;
  limit: string;
  kind: QuotaWindow['kind'];
  usageKind: ProviderObservation['kind'];
  usageQuality?: 'estimated';
  remaining?: boolean;
  undatedWindow?: true;
  timezone?: string;
  unit: Unit;
  currency?: string;
  resourcePattern?: RegExp;
  scope: QuotaWindow['scope'];
  windowType: QuotaWindow['windowType'];
  cadence?: QuotaWindow['windowCadence'];
  sourceRef: string;
}

const upstashIndexRules = upstashIndexProducts.flatMap(({id,prefix}):Rule[] => {
  const matches = [
    ['stored_vectors','vector_capacity','count','vectors',null],
    ['queries_today','daily_query_limit','requests','daily-queries','day'],
    ['updates_today','daily_update_limit','requests','daily-updates','day'],
    ['bandwidth_this_month','monthly_bandwidth_limit','bytes','monthly-bandwidth','month']
  ] as const;
  const reranks = ['reranks_this_month','monthly_rerank_limit','requests','monthly-reranks','month'] as const;
  return (id==='search' ? [...matches,reranks] : matches).map(([used,limit,unit,source,cadence])=>({
    used:id+'_resource_'+used,limit:id+'_resource_'+limit,unit,kind:'hard_limit',usageKind:'gauge',
    scope:'resource',resourcePattern:new RegExp('^'+prefix+'[a-f0-9-]{36}$'),
    windowType:cadence ? 'calendar' : 'instant',cadence,sourceRef:'upstash.'+id+'.'+source
  }));
});

// Official source references checked on 2026-11-30.
const rules: ReadonlyMap<string, readonly Rule[]> = new Map([
  ['firecrawl',[{
    used:'concurrent_jobs',limit:'concurrency_limit',kind:'hard_limit',usageKind:'gauge',unit:'count',
    scope:'account',resourcePattern:/^account$/,windowType:'instant',sourceRef:'firecrawl.concurrency-check'
  }]],
  ...(['searchapi','serpapi'] as const).map((provider):[string, Rule[]]=>[provider,[
    {used:'monthly_searches',limit:'monthly_search_limit',kind:'included',usageKind:'gauge',unit:'requests',
      scope:'account',resourcePattern:/^account$/,windowType:'billing',undatedWindow:true,sourceRef:provider+'.account.monthly'},
    {used:'hourly_searches',limit:'hourly_limit',kind:'rate_limit',usageKind:'gauge',unit:'requests',
      scope:'account',resourcePattern:/^account$/,windowType:'calendar',undatedWindow:true,sourceRef:provider+'.account.hourly'}
  ]]),
  ['scraperapi',[
    {used:'request_count',limit:'request_limit',kind:'included',usageKind:'gauge',unit:'requests',
      scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'scraperapi.account.cycle-requests'},
    {used:'concurrent_requests',limit:'concurrency_limit',kind:'hard_limit',usageKind:'gauge',unit:'requests',
      scope:'account',resourcePattern:/^account$/,windowType:'instant',sourceRef:'scraperapi.account.concurrency'}
  ]],
  ['scrapingant',[{
    used:'credits_used',limit:'credit_limit',kind:'included',usageKind:'gauge',unit:'credits',
    scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'scrapingant.subscription.credits'
  }]],
  ['scrapingbee',[
    {used:'credits_used',limit:'credit_limit',kind:'included',usageKind:'gauge',unit:'credits',
      scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'scrapingbee.usage.credits'},
    {used:'concurrent_requests',limit:'concurrency_limit',kind:'hard_limit',usageKind:'gauge',unit:'requests',
      scope:'account',resourcePattern:/^account$/,windowType:'instant',sourceRef:'scrapingbee.usage.concurrency'}
  ]],
  ['getblock',[{
    used:'webhook_addresses_used',limit:'webhook_addresses_limit',kind:'hard_limit',usageKind:'gauge',unit:'count',
    scope:'account',resourcePattern:/^account$/,windowType:'instant',sourceRef:'getblock.webhooks.address-limit'
  }]],
  ['tavily',[
    {used:'plan_used',limit:'plan_limit',kind:'included',usageKind:'gauge',unit:'credits',
      scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'tavily.usage.plan'},
    {used:'paygo_used',limit:'paygo_limit',kind:'budget',usageKind:'gauge',unit:'credits',
      scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'tavily.usage.paygo'},
    {used:'key_used',limit:'key_limit',kind:'hard_limit',usageKind:'gauge',unit:'credits',
      scope:'resource',resourcePattern:/^key\/[a-f0-9]{64}$/,windowType:'billing',sourceRef:'tavily.usage.key'}
  ]],
  ['bannerbear',[
    {used:'used_credits',limit:'credit_limit',kind:'included',usageKind:'gauge',unit:'credits',
      scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'bannerbear.native-credits'},
    {used:'ai_used_credits',limit:'ai_credit_limit',kind:'included',usageKind:'gauge',unit:'credits',
      scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'bannerbear.ai-quota'},
    {used:'instant_url_renders',limit:'instant_url_render_limit',kind:'hard_limit',usageKind:'gauge',unit:'count',
      scope:'resource',resourcePattern:/^workspace\/[^/]+\/instant-url\/[^/]+$/,
      windowType:'lifetime',sourceRef:'bannerbear.instant-url'}
  ]],
  ['pdfshift',[{
    used:'used_credits',limit:'effective_limit',kind:'hard_limit',usageKind:'gauge',unit:'credits',
    scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'pdfshift.credits.usage'
  }]],
  ['bitly',[
    {used:'plan_count',limit:'plan_limit',kind:'included',usageKind:'gauge',unit:'count',scope:'resource',
      resourcePattern:/^organization\/[^/]+\/plan\/[^/]+$/,windowType:'calendar',cadence:'month',timezone:'UTC',sourceRef:'bitly.organization.plan-limits'},
    {used:'platform_count',limit:'platform_limit',kind:'rate_limit',usageKind:'gauge',unit:'count',scope:'resource',
      resourcePattern:/^platform\/[a-f0-9]{64}\/[A-Z]+$/,windowType:'instant',sourceRef:'bitly.platform-limits'}
  ]],
  ['browserstack',([
    ['running_sessions','session_limit','automate-plan'],
    ['queued_sessions','queue_limit','automate-plan'],
    ['app_running_sessions','app_session_limit','app-plan'],
    ['app_queued_sessions','app_queue_limit','app-plan'],
    ['js_running_sessions','js_session_limit','javascript-status'],
    ['pool_running_sessions','pool_session_limit','app-pool'],
    ['pool_queued_sessions','pool_queue_limit','app-pool']
  ] as const).map(([used,limit,source]):Rule=>({
    used,limit,scope:source==='app-pool'?'resource':'account',kind:'hard_limit',usageKind:'gauge',unit:'count',
    windowType:'instant',resourcePattern:source==='app-pool'?/^app-automate\/caller-pool$/:/^account$/,
    sourceRef:'browserstack.'+source
  }))],
  ['pagerduty',[{
    used:'allocated_seats',limit:'seat_capacity',scope:'resource',kind:'hard_limit',usageKind:'gauge',unit:'count',
    windowType:'instant',resourcePattern:/^license\/[^/]+$/,sourceRef:'pagerduty.licenses'
  }]],
  ['mailtrap',['sandbox_sent','sandbox_forwarded','sending_sent','marketing_sent'].map((meter): Rule => ({
    used:'cycle_'+meter+'_used',limit:'cycle_'+meter+'_limit',kind:'included',usageKind:'gauge',
    unit:'emails',scope:'account',resourcePattern:/^billing\/subscription$/,
    windowType:'billing',sourceRef:'mailtrap.billing.usage'
  }))],
  ['convertapi',[{
    used:'used_conversions',limit:'included_conversions',kind:'included',usageKind:'gauge',unit:'count',
    scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'convertapi.user.plan'
  }]],
  ['sendgrid',[{
    used:'emails_used',limit:'email_limit',kind:'included',usageKind:'gauge',unit:'emails',
    scope:'account',resourcePattern:/^account$/,windowType:'billing',sourceRef:'sendgrid.user.credits'
  }]],
  ['sumologic',[
    {used:'resource_quota_remaining',limit:'resource_quota',kind:'hard_limit',usageKind:'gauge',remaining:true,
      unit:'count',scope:'resource',resourcePattern:/^quota\/(?:scheduled-views|partitions|fields|field-extraction-rules)$/,
      windowType:'instant',sourceRef:'sumologic.resource-quota'},
    {used:'active_monitors',limit:'monitor_limit',kind:'hard_limit',usageKind:'gauge',unit:'count',scope:'resource',
      resourcePattern:/^monitor\/(?:logs|metrics)$/,windowType:'instant',sourceRef:'sumologic.monitors.usage'},
    {used:'active_slos',limit:'slo_limit',kind:'hard_limit',usageKind:'gauge',unit:'count',scope:'resource',
      resourcePattern:/^slo\/(?:logs|metrics|monitors)$/,windowType:'instant',sourceRef:'sumologic.slos.usage'}
  ]],
  ['telnyx',[{
    used:'global_channels_allocated',limit:'global_channels_limit',kind:'hard_limit',usageKind:'gauge',
    unit:'count',scope:'account',resourcePattern:/^account$/,windowType:'instant',sourceRef:'telnyx.managed-accounts.global-outbound-channels'
  }]],
  ['mailgun',[{
    used:'monthly_messages_sent',limit:'monthly_custom_limit',kind:'hard_limit',usageKind:'period_total',
    unit:'emails',scope:'resource',resourcePattern:/^region\/(?:us|eu|au)$/,windowType:'calendar',cadence:'month',
    sourceRef:'mailgun.region.custom-monthly-cap'
  }]],
  ['mailersend',[
    {used:'daily_requests_used',limit:'daily_request_limit',kind:'hard_limit',usageKind:'gauge',unit:'requests',
      scope:'account',resourcePattern:/^account$/,windowType:'calendar',cadence:'day',timezone:'UTC',sourceRef:'mailersend.account.api-quota'},
    {used:'cycle_usage',limit:'cycle_limit',kind:'hard_limit',usageKind:'gauge',unit:'count',
      scope:'resource',resourcePattern:/^channel\/(?:email|sms|whatsapp)$/,windowType:'billing',sourceRef:'mailersend.account.channel-cap'},
    {used:'resource_used',limit:'resource_limit',kind:'hard_limit',usageKind:'gauge',unit:'count',
      scope:'resource',resourcePattern:/^resource\/(?:domains|users|free_accountant_seat|templates|smtp_users|api_tokens|webhooks)$/,
      windowType:'instant',sourceRef:'mailersend.account.resource-cap'}
  ]],
  ['civo', civoQuotaFields.map(([,key,unit]): Rule => ({
    used:key+'_used',limit:key+'_limit',kind:'hard_limit',usageKind:'gauge',unit,
    scope:'account',resourcePattern:/^account$/,windowType:'instant',sourceRef:'civo.account.quota'
  }))],
  ['turso', ([
    ['organization_rows_read','active_plan_rows_read_limit','rows','calendar'],
    ['organization_rows_written','active_plan_rows_written_limit','rows','calendar'],
    ['organization_bytes_synced','active_plan_bytes_synced_limit','bytes','calendar'],
    ['organization_storage_bytes','active_plan_storage_limit_bytes','bytes','instant'],
    ['organization_databases','active_plan_database_limit','count','instant'],
    ['organization_locations','active_plan_location_limit','count','instant'],
    ['organization_groups','active_plan_group_limit','count','instant']
  ] as const).map(([used,limit,unit,windowType]): Rule => ({
    used,limit,unit,windowType,kind:'included',
    usageKind:windowType === 'calendar' ? 'period_total' : 'gauge',scope:'account',
    resourcePattern:/^organization\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/,
    ...(windowType === 'calendar' ? {cadence:'month',timezone:'UTC'} : {}),sourceRef:'turso.organization.subscription-limits'
  }))],
  ['apify', apifyMeters.map(([field,,key,unit]): Rule => ({
    used:apifyUsedKey(key),limit:key+'_limit',kind:'hard_limit',usageKind:'gauge',unit,
    ...(unit === 'money' ? {currency:'USD'} : {}),resourcePattern:/^account$/,scope:'account',
    windowType:field.startsWith('monthly') ? 'billing' : 'instant',
    sourceRef:'apify.account.limits'
  }))],
  ['venice', [{
    used:'diem_balance',limit:'diem_allocation',kind:'included',usageKind:'balance',remaining:true,
    unit:'diem',resourcePattern:/^account$/,scope:'account',windowType:'calendar',cadence:'day',timezone:'UTC',
    sourceRef:'venice.billing.diem-epoch'
  }]],
  ['hostinger', (['emails','recipients','ai_credits'] as const).map((metric): Rule => ({
    used:`reach_${metric}_used`,limit:`reach_${metric}_limit`,kind:'included',usageKind:'gauge',
    unit:metric === 'emails' ? 'emails' : metric === 'recipients' ? 'count' : 'credits',
    scope:'resource',resourcePattern:/^reach-order\/[1-9]\d{0,18}$/,
    windowType:'calendar',cadence:'month',timezone:'UTC',sourceRef:'hostinger.reach.limits'
  }))],
  ['aws', [{
    used:'free_tier_used',limit:'free_tier_limit',kind:'free_tier',usageKind:'period_total',usageQuality:'estimated',unit:'units',
    scope:'resource',resourcePattern:/^free-tier\//,windowType:'calendar',cadence:'month',sourceRef:'aws.freetier.usage'
  }]],
  ['upcloud', [{
    used:'current_month_network_usage_bytes',limit:'accumulated_network_quota_bytes',kind:'included',usageKind:'gauge',
    unit:'bytes',resourcePattern:/^account$/,scope:'account',windowType:'calendar',cadence:'month',
    sourceRef:'upcloud.account.current-network-usage'
  }]],
  // The Developer API describes both sides as bytes for the identified Redis database.
  // The daily bandwidth fields do not publish a reset timestamp or timezone.
  // The database request limit covers commands but the monthly stats count requests.
  // The Pay as You Go budget can exclude fixed-plan costs incurred earlier in the month.
  // https://upstash.com/docs/devops/developer-api/redis/get_database_stats
  // https://upstash.com/docs/devops/developer-api/redis/get_database
  // https://upstash.com/pricing/redis
  ['upstash', [
    {
      used: 'daily_bandwidth_bytes', limit: 'daily_bandwidth_limit_bytes', kind: 'hard_limit', usageKind: 'period_total',
      unit: 'bytes', scope: 'resource', windowType: 'calendar', cadence: 'day', sourceRef: 'upstash.redis.daily-bandwidth'
    },
    {
      used: 'current_storage_bytes', limit: 'disk_limit_bytes', kind: 'hard_limit', usageKind: 'gauge',
      unit: 'bytes', scope: 'resource', windowType: 'instant', sourceRef: 'upstash.redis.current-storage'
    },
    ...upstashIndexRules
  ]],
  ['posthog', [
    {
      used:'product_spend',limit:'product_spend_limit',kind:'hard_limit',usageKind:'gauge',unit:'money',currency:'USD',
      scope:'resource',resourcePattern:/^product\/[a-zA-Z0-9_.%~-]+$/,windowType:'billing',
      sourceRef:'posthog.organization-billing.limits'
    },
    ...(['count','requests','rows','megabytes','emails','credits'] as const).map((unit):Rule => ({
      used:'native_product_usage',limit:'native_product_usage_limit',kind:'hard_limit',usageKind:'gauge',unit,
      scope:'resource',resourcePattern:/^product\/[a-z0-9][a-z0-9_-]{0,127}(?:\/addon\/[a-z0-9][a-z0-9_-]{0,127})?$/i,
      windowType:'billing',sourceRef:'posthog.organization-billing.usage'
    }))
  ]]
]);

function scopeId(point: ProviderObservation, rule: Rule): string | null {
  if (rule.scope === 'account') {
    const matches = rule.resourcePattern?.test(point.resourceId) ?? point.resourceId === 'account/billing-period/' + point.periodStart;
    return matches && (rule.windowType === 'instant' || rule.undatedWindow || point.periodStart || ['bannerbear.used_credits','bannerbear.credit_limit','bannerbear.ai_used_credits','bannerbear.ai_credit_limit',
      'pdfshift.used_credits','pdfshift.effective_limit','tavily.plan_used','tavily.plan_limit','tavily.paygo_used','tavily.paygo_limit',
      'convertapi.used_conversions','convertapi.included_conversions','sendgrid.emails_used','sendgrid.email_limit',
      'scraperapi.request_count','scraperapi.request_limit','scrapingant.credits_used','scrapingant.credit_limit',
      'scrapingbee.credits_used','scrapingbee.credit_limit'].includes(point.metricId)) ? 'account' : null;
  }
  const pattern = rule.resourcePattern ?? /^redis\/[a-zA-Z0-9_-]+$/;
  return pattern.test(point.resourceId) ? point.resourceId : null;
}

function sampleKey(point: ProviderObservation): string {
  return JSON.stringify([point.resourceId, point.observedAt, point.periodStart ?? null, point.periodEnd ?? null, point.resetAt ?? null]);
}

// Workers Paid grants monthly inclusions. The collector attaches verified subscription evidence to the limit.
// https://developers.cloudflare.com/workers/platform/pricing/
const workersAllowanceMeters = [['requests', 'requests'], ['cpu_ms', 'ms']] as const;

function currentCloudflareBillingPeriod(point: ProviderObservation) {
  const { periodStart, periodEnd, resetAt, observedAt, resourceId } = point;
  if (!periodStart || !periodEnd || resetAt !== periodEnd || resourceId !== 'account/billing-period/' + periodStart) return false;
  try {
    const observed = instant(observedAt, true);
    return instant(periodStart, true) === periodStart && instant(periodEnd, true) === periodEnd &&
      periodStart <= observed && observed < periodEnd;
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause;
    return false;
  }
}

function cloudflareUsageAmount(usage: readonly ProviderObservation[]): string | null {
  const [point] = usage;
  if (usage.length !== 1 || point?.completeness !== 'complete') return null;
  try {
    const value = decimal(point.value, point.unit === 'requests');
    return value.startsWith('-') ? null : value;
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause;
    return null;
  }
}

function mapCloudflareWorkersAllowances(connectionId: string, points: readonly ProviderObservation[]): QuotaWindow[] {
  const byMetric = Map.groupBy(points.filter(point => point.source === 'api' && point.quality === 'actual' &&
    point.coverage === 'account' && point.currency === undefined && /^[a-f0-9]{32}$/.test(point.quotaAccountId ?? '')), point => point.metricId);
  const windows: QuotaWindow[] = [];
  for (const [meter, unit] of workersAllowanceMeters) {
    const metricKey = 'cloudflare.workers_standard_metered_' + meter;
    const limits = (byMetric.get('cloudflare.workers_standard_included_' + meter) ?? []).filter(point =>
      point.kind === 'limit' && point.unit === unit && point.quotaLimitKind === 'finite' &&
      point.completeness === 'complete' && currentCloudflareBillingPeriod(point));
    if (limits.length !== 1) continue;
    const limit = limits[0]!;
    const snapshot = sampleKey(limit);
    const usage = (byMetric.get(metricKey) ?? []).filter(point => point.kind === 'period_total' && point.unit === unit &&
      point.quotaAccountId === limit.quotaAccountId && sampleKey(point) === snapshot);
    try {
      windows.push(normalizeQuotaWindow({
        connectionId, metricKey, scopeId: 'account', scope: 'account', used: cloudflareUsageAmount(usage),
        limit: limit.value, limitKind: 'finite', unit, currency: null, kind: 'included', windowType: 'billing', windowCadence: 'month',
        windowStart: limit.periodStart!, windowEnd: limit.periodEnd!, resetAt: limit.periodEnd!, timezone: null,
        observedAt: limit.observedAt, sourceRef: 'cloudflare.workers-paid.' + meter, quality: 'actual', coverage: 'complete'
      }));
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause;
    }
  }
  return windows;
}

const nanoCapByMetric = new Map(nanoCaps.map(cap => ['nanogpt.'+cap.id,cap]));
const nanoCadence = {daily:'day',weekly:'week',monthly:'month'} as const;

const resendQuotaRules = [
  {used:'daily_emails',limit:'daily_limit',unit:'emails',windowType:'rolling',cadence:'day',kind:'hard_limit'},
  {used:'monthly_emails',limit:'monthly_limit',unit:'emails',windowType:'calendar',cadence:'month',kind:'included'},
  ...resendQuotas.map(([id,unit])=>({used:id+'_used',limit:id+'_limit',unit,
    windowType:id==='automation_runs'?'billing' as const:'instant' as const,kind:id==='ai_credits'?'included' as const:'hard_limit' as const,
    cadence:null}))
] as const;
function mapResendWindows(connectionId:string,points:readonly ProviderObservation[]):QuotaWindow[]{
  const byMetric=Map.groupBy(points.filter(point=>point.source==='api'&&point.quality==='actual'&&point.coverage==='account'&&
    point.resourceId==='account'&&point.completeness==='complete'&&!point.currency),point=>point.metricId);
  const windows:QuotaWindow[]=[];
  for(const rule of resendQuotaRules){
    for(const limit of byMetric.get('resend.'+rule.limit)??[]){
      if(limit.kind!=='limit'||limit.unit!==rule.unit)continue;
      const used=(byMetric.get('resend.'+rule.used)??[]).find(point=>point.kind==='gauge'&&point.unit===rule.unit&&
        sampleKey(point)===sampleKey(limit));
      if(!used)continue;
      const unlimited=limit.quotaLimitKind==='unlimited';
      if(unlimited&&limit.value!=='0')continue;
      try{
        windows.push(normalizeQuotaWindow({connectionId,metricKey:used.metricId,scopeId:'account',scope:'account',used:used.value,
          limit:unlimited?null:limit.value,limitKind:unlimited?'unlimited':'finite',unit:used.unit,currency:null,
          kind:rule.kind,windowType:rule.windowType,windowCadence:rule.cadence,windowStart:used.periodStart??null,
          windowEnd:used.periodEnd??used.resetAt??null,resetAt:used.resetAt??null,
          timezone:used.periodStart&&used.periodEnd?'UTC':null,observedAt:used.observedAt,
          sourceRef:'resend.team.usage',quality:'actual',coverage:'complete'}));
      }catch(cause){if(!(cause instanceof ProviderError))throw cause;}
    }
  }
  return windows;
}

function mapNanoCaps(connectionId:string, points:readonly ProviderObservation[]): QuotaWindow[] {
  const windows:QuotaWindow[] = [];
  for (const point of points) {
    const cap = nanoCapByMetric.get(point.metricId);
    if (!cap || point.source !== 'api' || point.kind !== 'limit' || point.unit !== cap.unit || point.quality !== 'actual' ||
        point.coverage !== 'resource' || point.completeness !== 'complete' || !/^key\/[1-9]\d{0,31}$/.test(point.resourceId) ||
        point.currency !== (cap.unit === 'money' ? 'USD' : undefined)) continue;
    try {
      const {periodStart,periodEnd} = nanoQuotaPeriod(instant(point.observedAt,true),cap.period);
      if (point.periodStart !== periodStart || point.periodEnd !== periodEnd || point.resetAt !== periodEnd) continue;
      const unlimited = point.quotaLimitKind === 'unlimited';
      if (unlimited && (cap.meter === 'subscription_input_tokens' || point.value !== '0')) continue;
      windows.push(normalizeQuotaWindow({
        connectionId, metricKey:point.metricId, scopeId:point.resourceId, scope:'resource', used:null,
        limit:unlimited ? null : point.value, limitKind:unlimited ? 'unlimited' : 'finite',
        unit:point.unit, currency:point.currency ?? null,
        kind:cap.meter === 'subscription_input_tokens' ? 'included' : 'hard_limit', windowType:'calendar',
        windowCadence:nanoCadence[cap.period], windowStart:periodStart, windowEnd:periodEnd, resetAt:periodEnd,
        timezone:'UTC', observedAt:point.observedAt, sourceRef:'nanogpt.management-api.key-limits', quality:'actual', coverage:'complete'
      }));
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause;
    }
  }
  return windows;
}

function mapMoonshotProjectCaps(connectionId:string,points:readonly ProviderObservation[]):QuotaWindow[] {
  const windows:QuotaWindow[]=[];
  for (const point of points) {
    const cap=projectCaps.find(period=>point.metricId===`moonshot.project_${period}_spend_limit`);
    if (!cap || point.source!=='api' || point.quality!=='actual' || point.kind!=='limit' || point.unit!=='money' ||
      point.coverage!=='resource' || point.completeness!=='complete' || !/^project\/[a-f0-9]{64}$/.test(point.resourceId) ||
      (point.currency!=='USD' && point.currency!=='CNY')) continue;
    const unlimited=point.quotaLimitKind==='unlimited';
    if (unlimited !== (point.value==='0')) continue;
    try {
      const observed=instant(point.observedAt,true);
      const local=new Date(Date.parse(observed)+8*3_600_000).toISOString();
      const month=utcCalendarMonth(local);
      const day=moonshotReportingDay(cap==='daily'?local.slice(0,10):month.periodStart.slice(0,10));
      const end=cap==='total'?null:cap==='daily'?day.periodEnd:moonshotReportingDay(month.periodEnd.slice(0,10)).periodStart;
      windows.push(normalizeQuotaWindow({connectionId,metricKey:point.metricId,scopeId:point.resourceId,scope:'resource',used:null,
        limit:unlimited?null:point.value,limitKind:unlimited?'unlimited':'finite',unit:'money',currency:point.currency,kind:'hard_limit',
        windowType:cap==='total'?'lifetime':'calendar',windowCadence:cap==='total'?null:cap==='daily'?'day':'month',
        windowStart:cap==='total'?null:day.periodStart,windowEnd:end,resetAt:end,timezone:cap==='total'?null:'Asia/Shanghai',
        observedAt:observed,sourceRef:'moonshot.admin.project-spend-limits',quality:'actual',coverage:'complete'}));
    } catch (error) { if (!(error instanceof ProviderError)) throw error; }
  }
  return windows;
}

const aimlapiCapCadences = new Map<string,QuotaWindow['windowCadence']>([
  ['aimlapi.'+aimlapiLimits.day,'day'],['aimlapi.'+aimlapiLimits.week,'week'],
  ['aimlapi.'+aimlapiLimits.month,'month'],['aimlapi.'+aimlapiLimits.no_reset,null]
]);
function mapAimlapiKeyLimits(connectionId:string,points:readonly ProviderObservation[]){
  const windows:QuotaWindow[]=[];
  for(const point of points){
    const cadence=aimlapiCapCadences.get(point.metricId);
    if(cadence===undefined||point.kind!=='limit'||point.unit!=='money'||point.currency!=='USD'||
      point.source!=='api'||point.quality!=='actual'||point.completeness!=='complete'||point.coverage!=='resource'||
      !/^key\/[a-f0-9]{64}$/.test(point.resourceId)||point.periodStart||point.periodEnd||point.resetAt||point.quotaLimitKind==='unlimited')continue;
    try {
      windows.push(normalizeQuotaWindow({connectionId,metricKey:point.metricId,scopeId:point.resourceId,scope:'resource',
        used:null,limit:point.value,limitKind:'finite',unit:'money',currency:'USD',kind:'hard_limit',
        windowType:cadence?'calendar':'lifetime',windowCadence:cadence,windowStart:null,windowEnd:null,resetAt:null,timezone:null,
        observedAt:point.observedAt,sourceRef:'aimlapi.management.keys.limits',quality:'actual',coverage:'complete'}));
    } catch(cause) { if(!(cause instanceof ProviderError))throw cause; }
  }
  return windows;
}

/** Match same-snapshot observations only. Previously collected usage and limits can describe different windows or plans. */
export function mapProviderQuotaWindows(providerId: string, connectionId: string, points: readonly ProviderObservation[]): QuotaWindow[] {
  if (providerId === 'cloudflare') return mapCloudflareWorkersAllowances(connectionId,points);
  if (providerId === 'aimlapi') return mapAimlapiKeyLimits(connectionId,points);
  if (providerId === 'nanogpt') return mapNanoCaps(connectionId,points);
  if (providerId === 'moonshot') return mapMoonshotProjectCaps(connectionId,points);
  if (providerId === 'resend') return mapResendWindows(connectionId,points);
  // OpenRouter purchased and used credits describe balance. Its scoped key budgets come from a separate endpoint.
  // https://openrouter.ai/docs/api/api-reference/credits/get-credits
  // https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key
  const providerRules = rules.get(providerId);
  if (!providerRules) return [];
  const requiresWindow = ['apify','aws','hostinger','mailtrap','posthog','turso','upcloud','venice'].includes(providerId);
  const byMetric = Map.groupBy(points.filter((point) => point.source === 'api'), (point) => point.metricId);
  const windows: QuotaWindow[] = [];
  for (const rule of providerRules) {
    const nativePosthog = providerId === 'posthog' && rule.used === 'native_product_usage';
    const readings = (metric: string, kind: ProviderObservation['kind'], quality: 'actual' | 'estimated') => Map.groupBy(
      (byMetric.get(providerId + '.' + metric) ?? []).filter((point) => point.kind === kind && point.unit === rule.unit &&
        point.quality === quality && (point.currency ?? undefined) === rule.currency && point.coverage === rule.scope && scopeId(point, rule) !== null &&
        (!requiresWindow || rule.windowType === 'instant' || Boolean(point.periodStart && point.periodEnd)) &&
        (rule.windowType !== 'instant' || (!point.periodStart && !point.periodEnd && !point.resetAt))), sampleKey
    );
    const limits = readings(rule.limit, 'limit', 'actual');
    const usageReports = readings(rule.used,rule.usageKind,rule.usageQuality ?? 'actual');
    if (providerId==='upstash' && upstashIndexRules.includes(rule)) for (const [key,items] of limits) {
      const [point] = items;
      if (usageReports.has(key) || items.length!==1 || !point?.quotaLimitKind) continue;
      try {
        windows.push(normalizeQuotaWindow({
          connectionId,metricKey:providerId+'.'+rule.used,scopeId:point.resourceId,scope:rule.scope,used:null,
          limit:point.quotaLimitKind==='finite'?point.value:null,limitKind:point.quotaLimitKind,
          unit:rule.unit,currency:null,kind:rule.kind,windowType:rule.windowType,windowCadence:rule.cadence ?? null,
          windowStart:null,windowEnd:null,resetAt:null,timezone:null,observedAt:point.observedAt,
          sourceRef:rule.sourceRef,quality:'actual',coverage:point.completeness
        }));
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
      }
    }
    for (const [key, usage] of usageReports) {
      const allowance = limits.get(key);
      if (usage.length !== 1) continue;
      const used = usage[0]!;
      const unlimitedUsage = ['pagerduty','getblock','tavily'].includes(providerId)&&
        used.quotaLimitKind==='unlimited'&&allowance===undefined;
      if (!unlimitedUsage&&allowance?.length!==1) continue;
      const limit = allowance?.[0] ?? used;
      if (nativePosthog && (limit.quotaLimitKind !== 'finite' || limit.reportedDate !== used.reportedDate ||
          used.observedAt < used.periodStart! || used.observedAt >= used.periodEnd!)) continue;
      if (providerId === 'upcloud' && (!used.providerUpdatedAt || used.providerUpdatedAt !== limit.providerUpdatedAt)) continue;
      if (['apify','mailtrap'].includes(providerId) && rule.windowType === 'billing' &&
          (used.observedAt < used.periodStart! || used.observedAt >= used.periodEnd!)) continue;
      if (rule.remaining && rule.windowType!=='instant' && (!used.periodStart?.endsWith('T00:00:00.000Z') ||
          Date.parse(used.periodEnd!) - Date.parse(used.periodStart) !== 86_400_000 || used.resetAt !== used.periodEnd ||
          used.observedAt < used.periodStart || used.observedAt >= used.periodEnd!)) continue;
      try {
        if (providerId === 'hostinger') {
          const month = utcCalendarMonth(used.observedAt);
          if (used.periodStart !== month.periodStart || used.periodEnd !== month.periodEnd || used.resetAt !== month.periodEnd) continue;
        }
        const amount = rule.remaining ? combineDecimals(limit.value,used.value,'subtract') : used.value;
        const limitKind = unlimitedUsage || (['turso','mailersend','upstash'].includes(providerId) && limit.quotaLimitKind === 'unlimited') ? 'unlimited' : 'finite';
        windows.push(normalizeQuotaWindow({
          connectionId, metricKey: used.metricId, scopeId: scopeId(used, rule)!, scope: rule.scope,
          used: amount, limit: limitKind === 'finite' ? limit.value : null, limitKind, unit: rule.unit, currency: rule.currency ?? null,
          kind: rule.kind, windowType: rule.windowType, windowCadence: rule.cadence ?? null,
          windowStart: used.periodStart ?? null, windowEnd: used.periodEnd ?? null, resetAt: used.resetAt ?? null,
          timezone: rule.timezone ?? null, observedAt: providerId === 'upcloud' ? used.providerUpdatedAt! : used.observedAt,
          sourceRef: rule.sourceRef, quality: rule.usageQuality ?? 'actual',
          coverage: used.completeness === 'complete' && limit.completeness === 'complete' ? 'complete' : 'unknown'
        }));
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
      }
    }
  }
  if (providerId === 'upstash') {
    for (const point of byMetric.get('upstash.request_limit') ?? []) {
      if (point.quality !== 'actual' || !point.quotaLimitKind || point.kind !== 'limit' || point.unit !== 'commands' || point.coverage !== 'resource' ||
        !/^redis\/[a-zA-Z0-9_-]+$/.test(point.resourceId)) continue;
      windows.push(normalizeQuotaWindow({
        connectionId, metricKey: point.metricId, scopeId: point.resourceId, scope: 'resource', used: null,
        limit: point.quotaLimitKind === 'finite' ? point.value : null, limitKind: point.quotaLimitKind,
        unit: 'commands', currency: null, kind: 'hard_limit', windowType: 'calendar', windowCadence: 'month',
        windowStart: null, windowEnd: null, resetAt: null, timezone: null, observedAt: point.observedAt,
        sourceRef: 'upstash.redis.monthly-command-limit', quality: 'actual', coverage: point.completeness
      }));
    }
  }
  return windows;
}

/** A complete source can confirm that its previously measured pair is now absent. */
export function retiredProviderQuotaMetrics(providerId:string, refreshed:readonly string[] | undefined, windows:readonly QuotaWindow[]) {
  if (!refreshed || !['apify','bannerbear','browserstack','civo','convertapi','mailtrap','sendgrid','turso','venice'].includes(providerId)) return [];
  const seen = new Set(refreshed);
  const current = new Set(windows.map(window => window.metricKey));
  const fullKey = (metric:string) => providerId + '.' + metric;
  return (rules.get(providerId) ?? []).filter(rule =>
    (providerId === 'turso' || seen.has(fullKey(rule.used))) && seen.has(fullKey(rule.limit)) && !current.has(fullKey(rule.used))
  ).map(rule => fullKey(rule.used));
}
