import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'
import {dataForSeoOrigin} from '../../plugin-sdk/src/dataforseo.ts'

export const dataForSeoDocs='https://docs.dataforseo.com/v3/appendix/user_data/'
export const dataForSeoHistoryDocs='https://docs.dataforseo.com/v3/appendix/id_list/'
export const dataForSeoNames={
  funds:'dataforseo-account-funds',spend:'dataforseo-current-spend',requests:'dataforseo-current-requests',
  prices:'dataforseo-base-prices',tasks:'dataforseo-task-history'
} as const
export const dataForSeoSnapshotMetrics:readonly ProviderMetric[]=[
  ['balance','money','balance'],['total_deposits','money','counter'],
  ['daily_spend','money','gauge'],['minute_spend','money','gauge'],
  ['daily_spend_limit','money','limit'],['minute_spend_limit','money','limit'],
  ['daily_requests','requests','gauge'],['minute_requests','requests','gauge'],
  ['daily_request_limit','requests','limit'],['minute_request_limit','requests','limit'],
  ['base_price_per_request','money_per_unit','gauge'],['base_price_per_result','money_per_unit','gauge']
]
const metrics:ProviderMetric[]=[...dataForSeoSnapshotMetrics,
  ['daily_task_count','count','period_total'],['daily_task_reported_cost','money','period_total']]
export const dataForSeoDefinition:ProviderDefinition={
  id:'dataforseo',name:'DataForSEO',origin:dataForSeoOrigin,docsUrl:dataForSeoDocs,auth:'basic',
  category:'developer_tools',risk:'broad',capabilities:['usage','balance','quota'],history:'day',resources:true,maxRequests:8,
  fields:[{id:'username',labelKey:'username',kind:'text',required:true},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
  metrics,
  metadata:Object.fromEntries(metrics.map(([key,unit])=>{
    const tasks=key.startsWith('daily_task_')
    return [key,{grain:tasks||key.startsWith('daily_')?'daily':'unknown',history:tasks,aggregation:tasks?'none':'last',
      scope:tasks||key.startsWith('base_price_')?'resource':['balance','total_deposits'].includes(key)?'account':'unknown',
      ...(unit.startsWith('money')?{semantic:'money'}:{}),sourceDocsUrl:tasks?dataForSeoHistoryDocs:dataForSeoDocs}]
  }))
}
