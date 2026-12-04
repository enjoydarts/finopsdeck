import type {MetricKind,Unit} from '../../plugin-sdk/src/types.ts'

export const messageFields=[
  ['MessageSentCount','lifetime_messages_sent'],['MessageBlockedCount','lifetime_messages_blocked'],
  ['MessageHardBouncedCount','lifetime_messages_hard_bounced'],['MessageSoftBouncedCount','lifetime_messages_soft_bounced'],
  ['MessageClickedCount','lifetime_messages_clicked'],['MessageOpenedCount','lifetime_messages_opened'],
  ['MessageSpamCount','lifetime_messages_reported_spam'],['MessageUnsubscribedCount','lifetime_messages_unsubscribed'],
  ['MessageQueuedCount','lifetime_messages_queued'],['MessageDeferredCount','lifetime_messages_deferred'],
  ['MessageWorkFlowExitedCount','lifetime_workflow_exits'],['Total','lifetime_messages_processed']
] as const
export const campaignMessageFields=[
  ['ProcessedCount','campaign_messages_processed'],['DeliveredCount','campaign_messages_delivered'],
  ['OpenedCount','campaign_messages_opened'],['ClickedCount','campaign_messages_clicked']
] as const
export const mailjetMetrics: readonly (readonly [string,Unit,MetricKind])[]=[
  ...messageFields.slice(1).map(([,id])=>[id,'count','counter'] as const),
  ['lifetime_messages_bounced','count','counter'], // Identifies archived observations from the earlier adapter.
  ['lifetime_event_count','count','counter'],['lifetime_event_delay_seconds','seconds','counter'],
  ['daily_event_count','count','period_total'],['daily_message_count','count','period_total'],
  ['daily_event_delay_seconds','seconds','period_total'],['daily_message_delay_seconds','seconds','period_total'],
  ['contacts_count','count','gauge'],['contact_lists_count','count','gauge'],['visible_api_keys_count','count','gauge'],
  ['sent_campaigns_count','count','gauge'],
  ...campaignMessageFields.map(([,id])=>[id,'count','counter'] as const)
]
