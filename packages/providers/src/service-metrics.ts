import {mailjetMetrics} from '../mailjet/definition.ts'
import type { MetricKind, Unit } from '../../plugin-sdk/src/types.ts'

type Metric = readonly [string, Unit, MetricKind]
export const serviceMetrics: Readonly<Record<string,readonly Metric[]>> = {
  twilio:[
    ['daily_reported_usage_cost','money','cost'],['daily_sms','count','period_total'],
    ['daily_mms','count','period_total'],['daily_calls','count','period_total'],['daily_call_minutes','minutes','period_total'],
    ['daily_account_usage_cost','money','cost'],['daily_category_price','money','gauge'],
    ['daily_category_count','units','period_total'],['daily_category_usage','units','period_total'],
    ['daily_group_product_price','money','gauge'],['daily_group_product_usage','units','period_total']
  ],
  openrouter:[
    ['daily_inference_cost','money','cost'],['daily_byok_inference_cost','money','gauge'],
    ['daily_requests','requests','period_total'], ['daily_prompt_tokens','tokens','period_total'],
    ['daily_completion_tokens','tokens','period_total'],['daily_reasoning_tokens','tokens','period_total'],
    ['daily_cached_tokens','tokens','period_total']
  ],
  mailjet:mailjetMetrics
}
