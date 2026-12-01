import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

const base='https://docs.pagerduty.com/developer/api/reference/rest/'
export const pdDocs={licenses:base+'licenses/list-licenses',advance:base+'analytics/get-analytics-metrics-pd-advance-usage-features',
  incidents:base+'analytics/get-analytics-metrics-incidents-all'}
export const licenseKeys=['allocated_seats','available_seats','seat_capacity','allocated_role_seats']
export const aiFields=[['total_credits_used','ai_credits'],['total_use_count','ai_uses'],['total_proactive_credits_used','proactive_ai_credits'],
  ['total_proactive_use_count','proactive_ai_uses']] as const
export const incidentFields=[['total_incident_count','incidents'],['total_notifications','notifications'],['total_interruptions','interruptions'],
  ['total_business_hour_interruptions','business_hour_interruptions'],['total_off_hour_interruptions','off_hour_interruptions'],['total_sleep_hour_interruptions','sleep_hour_interruptions'],
  ['total_engaged_seconds','engaged_seconds'],['total_user_defined_engaged_seconds','user_defined_engaged_seconds'],['total_snoozed_seconds','snoozed_seconds'],
  ['total_escalation_count','escalations'],['total_incidents_acknowledged','acknowledged_incidents'],['total_incidents_auto_resolved','auto_resolved_incidents'],
  ['total_incidents_manual_escalated','manually_escalated_incidents'],['total_incidents_reassigned','reassigned_incidents'],['total_incidents_timeout_escalated','timeout_escalated_incidents']] as const
export const aiKeys=aiFields.flatMap(([,id])=>['daily_'+id,'daily_feature_'+id])
export const incidentKeys=incidentFields.map(([,id])=>'daily_'+id)
const metrics:ProviderMetric[]=[['allocated_seats','count','gauge'],['available_seats','count','gauge'],['seat_capacity','count','limit'],['allocated_role_seats','count','gauge'],
 ...aiKeys.map((k):ProviderMetric=>[k,k.endsWith('_credits')?'credits':'count','period_total']),
 ...incidentKeys.map((k):ProviderMetric=>[k,k.endsWith('_seconds')?'seconds':'count','period_total'])]
export const pagerdutyDefinition:ProviderDefinition={id:'pagerduty',name:'PagerDuty',category:'developer_tools',auth:'api_key',risk:'read_only',
 docsUrl:pdDocs.licenses,origin:['https://api.pagerduty.com','https://api.eu.pagerduty.com'],scopes:['Read-only General Access REST API key'],
 fields:[{id:'site',labelKey:'site',kind:'text',required:true},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
 capabilities:['usage','quota'],history:'day',maxRequests:3,resources:true,metrics,metadata:Object.fromEntries(metrics.map(([key])=>{
   const license=licenseKeys.includes(key),incident=incidentKeys.includes(key)
   return [key,{scope:license||key.startsWith('daily_feature_')?'resource':'account',grain:license?'instant':'daily',aggregation:license?'last':'sum',
    history:!license,sourceDocsUrl:license?pdDocs.licenses:incident?pdDocs.incidents:pdDocs.advance}]
 }))}
