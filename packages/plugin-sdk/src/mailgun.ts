import {previousUtcDay} from './time.ts'

export const mailgunOrigins = {
  us:'https://api.mailgun.net',eu:'https://api.eu.mailgun.net',au:'https://api.au.mailgun.net'
} as const
export type MailgunRegion = keyof typeof mailgunOrigins
export const mailgunPaths = {
  cap:'/v5/accounts/limit/custom/monthly',subaccounts:'/v5/accounts/subaccounts?limit=1&skip=0',
  usage:'/v1/analytics/usage/metrics',event:'/v1/analytics/metrics'
} as const
export const mailgunUsageCounts = [
  'processed_count','archived_count','email_validation_count','email_validation_bulk_count','email_validation_list_count',
  'email_validation_mailgun_count','email_validation_mailjet_count','email_validation_public_count','email_validation_single_count',
  'email_validation_valid_count','accessibility_count','accessibility_failed_count','domain_blocklist_monitoring_count',
  'email_preview_count','email_preview_failed_count','image_validation_count','image_validation_failed_count',
  'ip_blocklist_monitoring_count','link_validation_count','link_validation_failed_count','spam_content_check_count',
  'spam_content_check_failed_count','seed_test_count'
] as const
export const mailgunSendingCounts = [
  'accepted_count','accepted_incoming_count','accepted_outgoing_count','sent_count','delivered_count',
  'delivered_http_count','delivered_smtp_count','delivered_optimized_count','delivered_first_attempt_count',
  'delivered_two_plus_attempts_count','delayed_first_attempt_count','failed_count','permanent_failed_count',
  'permanent_failed_optimized_count','permanent_failed_old_count','temporary_failed_count','esp_block_count',
  'bounced_count','hard_bounces_count','delayed_bounce_count','opened_count','unique_opened_count',
  'clicked_count','unique_clicked_count','unsubscribed_count','complained_count','webhook_count',
  'suppressed_bounces_count','suppressed_complaints_count','suppressed_unsubscribed_count'
] as const
export function mailgunReportBounds(asOf:string) {
  const {periodStart,periodEnd}=previousUtcDay(asOf)
  const format=(at:number)=>new Date(at).toUTCString().replace('GMT','+0000')
  return {start:format(Date.parse(periodStart)),end:format(Date.parse(periodEnd)-1000)}
}
export function mailgunReportRequest(asOf:string,metrics:readonly string[]) {
  return {...mailgunReportBounds(asOf),resolution:'day',dimensions:['time'],metrics,
    include_subaccounts:true,include_aggregates:true}
}
export function mailgunReportGroups(kind:'usage'|'event',australia=false) {
  const fields=kind==='usage'?mailgunUsageCounts:australia?['processed_count',...mailgunSendingCounts]:mailgunSendingCounts
  return Array.from({length:Math.ceil(fields.length/10)},(_,i)=>fields.slice(i*10,i*10+10))
}
