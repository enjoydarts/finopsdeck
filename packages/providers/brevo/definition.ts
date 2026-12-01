import type {ProviderMetric} from '../src/provider-registration.ts'

export const brevoSources={
  plans:'brevo-account-plans',verticals:'brevo-plan-verticals',master:'brevo-master-plan',
  today:'brevo-current-email',email:'brevo-daily-email',sms:'brevo-daily-sms',inventory:'brevo-subaccount-inventory',child:'brevo-subaccount-plan'
} as const
export const brevoEmailEvents=['requests','delivered','hardBounces','softBounces','invalid','blocked','opens','uniqueOpens',
  'clicks','uniqueClicks','spamReports','unsubscribed'] as const
export const brevoSmsEvents=['requests','delivered','hardBounces','softBounces','blocked','unsubscribed','replied','accepted','rejected','skipped'] as const
export const masterFeatures=[
  ['quantity','master_feature_quantity'],['used','master_feature_used'],['remaining','master_feature_remaining'],
  ['quantityWithOverages','master_feature_quantity_with_overages'],['usedOverages','master_feature_used_overages']
] as const
export const subaccountDimensions=[
  ['credits','emails','email_credit'],['credits','sms','sms_credit'],['credits','whatsapp','whatsapp_credit'],
  ['credits','wpSubscribers','push_credit'],['credits','externalFeeds','external_feed_credit'],
  ['features','inbox','inbox'],['features','landingPage','landing_page'],
  ['features','salesUsers','sales_user'],['features','users','marketing_user']
] as const
export const subaccountPlanMetrics=subaccountDimensions.flatMap(([group,,key]):ProviderMetric[]=>[
  ['subaccount_'+key+'_quantity',group==='credits'?'credits':'count','limit'],
  ['subaccount_'+key+'_remaining',group==='credits'?'credits':'count','gauge']
])
export const brevoMetrics:readonly ProviderMetric[]=[
  ['today_requests','requests','period_total'],['today_delivered','emails','period_total'],['today_event_count','count','period_total'],
  ['daily_event_count','count','period_total'],['daily_sms_event_count','count','period_total'],['account_plan_credits','credits','balance'],
  ['vertical_active','count','gauge'],['vertical_allocated_credits','credits','limit'],['vertical_purchased_seats','count','limit'],
  ['vertical_used_seats','count','gauge'],['master_subaccounts','count','gauge'],
  ['subaccount_active','count','gauge'],...subaccountPlanMetrics,
  ...masterFeatures.map(([native,key]):ProviderMetric=>[key,'count',native==='quantity'||native==='quantityWithOverages'?'limit':'gauge'])
]
