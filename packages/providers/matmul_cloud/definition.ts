import type {ProviderDefinition,ProviderMetricMetadata} from '../src/provider-registration.ts'

const docs='https://matmul.cloud/docs/api'
const billing={sourceDocsUrl:docs+'#billing',grain:'instant',scope:'account',aggregation:'last'} as const
const posted={...billing,grain:'daily',semantic:'money',history:true,aggregation:'none'} as const
const instance={sourceDocsUrl:docs+'#instances',scope:'resource',grain:'instant',aggregation:'last'} as const
const all=(keys:string[],value:ProviderMetricMetadata)=>Object.fromEntries(keys.map(key=>[key,value]))
export const matmulDefinition:ProviderDefinition={
  id:'matmul_cloud',name:'MatMul Cloud',category:'cloud',origin:'https://api.matmul.cloud',docsUrl:docs+'#billing',
  auth:'api_key',risk:'broad',scopes:['Owner'],capabilities:['balance','usage','quota','cost'],maxRequests:11,resources:true,history:'day',
  metrics:[
    ['credit_balance','money','balance'],['spent_last_24h','money','gauge'],['purchased_last_24h','money','gauge'],
    ['daily_spend_limit','money','limit'],['instance_limit','count','limit'],['min_topup','money','limit'],
    ['max_topup','money','limit'],['rolling_topup_limit','money','limit'],['job_limit','count','limit'],
    ['account_frozen','count','gauge'],['account_verified','count','gauge'],['freeze_grace_remaining_hours','hours','gauge'],
    ['daily_posted_usage_cost','money','cost'],['daily_resource_usage_charge','money','gauge'],['daily_credit_purchase','money','gauge'],
    ['daily_adjustment','money','gauge'],['daily_refund','money','gauge'],['daily_dispute','money','gauge'],
    ['instance_hourly_rate','money_per_hour','gauge'],['instance_accrued_cost','money','gauge'],['instance_running_seconds','seconds','gauge'],
    ['instance_gpu_count','count','gauge'],['offer_hourly_rate','money_per_hour','gauge']],
  metadata:{
    ...all(['credit_balance','spent_last_24h','purchased_last_24h','daily_spend_limit','instance_limit','min_topup','max_topup',
      'rolling_topup_limit','job_limit','freeze_grace_remaining_hours','account_frozen','account_verified'],billing),
    ...all(['daily_posted_usage_cost','daily_credit_purchase','daily_adjustment','daily_refund','daily_dispute'],posted),
    daily_resource_usage_charge:{...posted,scope:'resource'},
    ...all(['instance_hourly_rate','instance_accrued_cost','instance_running_seconds','instance_gpu_count'],instance),
    offer_hourly_rate:{...instance,sourceDocsUrl:docs+'#offers'}
  }
}
