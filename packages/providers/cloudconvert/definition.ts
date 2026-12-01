import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const cloudConvertOrigin='https://api.cloudconvert.com'
export const cloudConvertDocs={user:'https://cloudconvert.com/docs/api-reference/users',jobs:'https://cloudconvert.com/docs/api-reference/jobs',tasks:'https://cloudconvert.com/docs/api-reference/tasks'}
export const cloudConvertSources={user:'cloudconvert-user',jobs:'cloudconvert-jobs',tasks:'cloudconvert-tasks',credits:'cloudconvert-task-credits',duration:'cloudconvert-task-duration'} as const
export const states=['waiting','processing','finished','error'] as const
export function countKeys(type:'jobs'|'tasks'){
 return ['visible_'+type,...states.map(status=>(status==='error'?'failed':status)+'_'+type)]
}
const metrics:ProviderMetric[]=[['remaining_credits','credits','balance'],...countKeys('jobs').map((key):ProviderMetric=>[key,'count','gauge']),
 ...countKeys('tasks').map((key):ProviderMetric=>[key,'count','gauge']),['finished_task_credits','credits','gauge'],
 ['finished_task_duration_seconds','seconds','gauge'],['operation_tasks','count','gauge'],['operation_finished_task_credits','credits','gauge'],
 ['operation_finished_task_duration_seconds','seconds','gauge']]
function metadata(key:string):ProviderMetricMetadata{
 return {scope:key.startsWith('operation_')?'resource':'account',grain:'instant',aggregation:'last',semantic:'gauge',
  sourceDocsUrl:key==='remaining_credits'?cloudConvertDocs.user:key.endsWith('_jobs')?cloudConvertDocs.jobs:cloudConvertDocs.tasks}
}
export const cloudConvertDefinition:ProviderDefinition={id:'cloudconvert',name:'CloudConvert',category:'developer_tools',origin:cloudConvertOrigin,
 docsUrl:cloudConvertDocs.user,auth:'api_key',risk:'read_only',scopes:['user.read','task.read'],capabilities:['balance','usage'],resources:true,
 maxRequests:13,metrics,metadata:Object.fromEntries(metrics.map(([key])=>[key,metadata(key)]))}
