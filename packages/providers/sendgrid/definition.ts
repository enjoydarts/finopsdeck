import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

const reference='https://www.twilio.com/docs/sendgrid/api-reference/'
export const sendGridDocs={
 credits:reference+'users-api/retrieve-your-credit-balance',account:reference+'users-api/get-a-users-account-information',
 stats:reference+'stats/retrieve-global-email-statistics',contacts:reference+'contacts/get-total-contact-count',
 inventory:reference+'subusers-api/list-all-subusers',childStats:reference+'subuser-statistics/retrieve-email-statistics-for-your-subuser',
 childCredits:reference+'subusers-api/get-credits-for-subuser'
}
export const sendGridCounters=['requests','processed','delivered','bounces','blocks','deferred','invalid_emails','bounce_drops',
 'spam_report_drops','unsubscribe_drops','spam_reports','unsubscribes','opens','unique_opens','clicks','unique_clicks'] as const
export const sendGridSources={credits:'sendgrid-credits',account:'sendgrid-account',stats:'sendgrid-stats',contacts:'sendgrid-contacts',
 inventory:'sendgrid-subusers',childStats:'sendgrid-subuser-stats',childCredits:'sendgrid-subuser-credits'} as const
const metrics:ProviderMetric[]=[['emails_used','emails','gauge'],['email_limit','emails','limit'],['emails_remaining','emails','gauge'],
 ['overdrawn_credits','emails','gauge'],['account_paid','count','gauge'],['sender_reputation','units','gauge'],
 ['contacts','count','gauge'],['billable_contacts','count','gauge'],['subusers_billable_contacts','count','gauge'],
 ['subuser_billable_contacts','count','gauge'],['visible_subusers','count','gauge'],['subuser_disabled','count','gauge'],
 ['subuser_credits_used','emails','gauge'],['subuser_credit_limit','emails','limit'],['subuser_credits_remaining','emails','gauge'],
 ['subuser_credits_unlimited','count','gauge'],...['daily_','subuser_daily_'].flatMap(p=>sendGridCounters.map((key):ProviderMetric=>[p+key,'count','period_total']))]
function metadata(key:string):ProviderMetricMetadata{
 const child=key.startsWith('subuser_'),scope=child?'resource':'account'
 if(key.startsWith('daily_')||key.startsWith('subuser_daily_'))return {scope,grain:'daily',semantic:'delta',history:true,
  aggregation:key.includes('unique_')?'none':'sum',sourceDocsUrl:child?sendGridDocs.childStats:sendGridDocs.stats}
 const sourceDocsUrl=key.includes('contacts')?sendGridDocs.contacts:['visible_subusers','subuser_disabled'].includes(key)?sendGridDocs.inventory:
  child?sendGridDocs.childCredits:['account_paid','sender_reputation'].includes(key)?sendGridDocs.account:sendGridDocs.credits
 return {scope,grain:'instant',semantic:'gauge',aggregation:'last',sourceDocsUrl}
}
export const sendGridDefinition:ProviderDefinition={id:'sendgrid',name:'Twilio SendGrid',category:'email',docsUrl:sendGridDocs.credits,
 origin:['https://api.sendgrid.com','https://api.eu.sendgrid.com'],auth:'api_key',risk:'read_only',capabilities:['usage','quota','subscription'],
 scopes:['user.credits.read','user.account.read','stats.global.read','subusers.read','subusers.stats.read','subusers.credits.read'],
 fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true},{id:'region',labelKey:'region',kind:'text',required:false}],
 resources:true,history:'day',maxRequests:16,metrics,metadata:Object.fromEntries(metrics.map(([key])=>[key,metadata(key)]))}
