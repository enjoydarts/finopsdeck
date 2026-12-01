import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'
export const statsDocs='https://postmarkapp.com/developer/api/stats-api'
export const streamDocs='https://postmarkapp.com/developer/api/message-streams-api'
export const deliveryDocs='https://postmarkapp.com/developer/api/bounce-api#delivery-stats'
export const inventoryDocs='https://postmarkapp.com/developer/api/servers-api#list-servers'
export const statsFields=[
 ['Sent','daily_emails_sent','emails'],['Bounced','daily_bounced','count'],['SMTPApiErrors','daily_api_errors','count'],
 ['SpamComplaints','daily_spam_complaints','count'],['Opens','daily_opens','count'],['UniqueOpens','daily_unique_opens','count'],
 ['TotalClicks','daily_clicks','count'],['UniqueLinksClicked','daily_unique_links_clicked','count'],['TotalTrackedLinksSent','daily_tracked_links_sent','count'],
 ['Tracked','daily_tracked_emails','emails'],['WithLinkTracking','daily_link_tracked_emails','emails'],['WithOpenTracking','daily_open_tracked_emails','emails'],
 ['WithClientRecorded','daily_client_recorded_emails','emails'],['WithPlatformRecorded','daily_platform_recorded_emails','emails'],
 ['BounceRate','daily_bounce_rate','percent'],['SpamComplaintsRate','daily_spam_complaint_rate','percent']
] as const
export const postmarkMetrics:ProviderMetric[]=[
 ...statsFields.flatMap(([,key,unit]):ProviderMetric[]=>[[key,unit,unit==='percent'?'gauge':'period_total'],['stream_'+key,unit,unit==='percent'?'gauge':'period_total']]),
 ['servers_visible','count','gauge'],['server_sandbox','count','gauge'],['stream_archived','count','gauge'],['inactive_addresses','count','gauge'],
 ['bounce_total','count','gauge'],['bounce_type_total','count','gauge']
]
export const postmarkMetadata:ProviderDefinition['metadata']=Object.fromEntries(postmarkMetrics.map(([key,unit,kind])=>{
 const daily=key.includes('daily_'),inventory=['servers_visible','server_sandbox'].includes(key)
 return [key,{grain:daily?'daily':'instant',scope:key==='servers_visible'?'account':'resource',history:daily,
  aggregation:kind==='period_total'?'sum':'last',semantic:unit==='percent'?'ratio':kind==='period_total'?'delta':'gauge',
  sourceDocsUrl:daily?statsDocs:inventory?inventoryDocs:key==='stream_archived'?streamDocs:deliveryDocs}]
}))
