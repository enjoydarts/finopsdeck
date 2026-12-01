import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

export const algoliaDocs='https://www.algolia.com/doc/rest-api/usage'
export const indexDocs='https://www.algolia.com/doc/rest-api/search/list-indices'
export const coreFields=[
  ['total_search_requests','daily_search_requests','requests','period_total'],['data_size','daily_index_data_size','bytes','gauge'],
  ['records','daily_records','count','gauge'],['file_size','daily_index_file_size','bytes','gauge'],
  ['total_search_operations','daily_search_operations','requests','period_total'],['total_recommend_requests','daily_recommend_requests','requests','period_total'],
  ['querysuggestions_total_search_requests','daily_query_suggestions_search_requests','requests','period_total'],
  ['querysuggestions_total_search_operations','daily_query_suggestions_search_operations','requests','period_total'],
  ['total_acl_operations','daily_acl_operations','requests','period_total'],['total_indexing_operations','daily_indexing_operations','requests','period_total'],
  ['total_records_operations','daily_record_operations','requests','period_total'],['total_synonym_operations','daily_synonym_operations','requests','period_total'],
  ['total_rules_operations','daily_rule_operations','requests','period_total'],['total_write_operations','daily_write_operations','requests','period_total'],
  ['total_read_operations','daily_read_operations','requests','period_total'],['total_operations','daily_operations','requests','period_total']
] as const
export const operationGroups={
  search_operations:['queries','multi_queries'],acl_operations:['get_api_key','get_api_keys','add_api_key','update_api_key','delete_api_key','list_api_key'],
  indexing_operations:['browse','clear_index','copy_move','delete_index','get_log','get_settings','set_settings','list_indices','wait_task'],
  record_operations:['add_record','batch','delete_by_query','delete_record','get_record','partial_update_record','update_record'],
  synonym_operations:['batch_synonym','clear_synonym','delete_synonym','get_synonym','query_synonym','update_synonym'],
  rule_operations:['batch_rules','clear_rules','delete_rules','get_rules','save_rules','search_rules']
} as const
export const suggestionTypes=['acl','indexing','records','synonym','rules','write','read','all'] as const
export const suggestionFields=suggestionTypes.map(type=>'querysuggestions_total_'+(type==='all'?'':type+'_')+'operations')
export const performanceFields=[
  ['avg_processing_time','daily_average_processing_time','ms','scalar'],['90p_processing_time','daily_p90_processing_time','ms','scalar'],
  ['99p_processing_time','daily_p99_processing_time','ms','scalar'],['queries_above_last_ms_processing_time','daily_slow_queries','requests','scalar'],
  ['max_qps','daily_peak_qps','requests_per_second','server'],['region_max_qps','daily_peak_qps','requests_per_second','region'],
  ['total_max_qps','daily_peak_qps','requests_per_second','scalar'],
  ['used_search_capacity','daily_peak_search_capacity','percent','server'],['avg_used_search_capacity','daily_average_search_capacity','percent','server'],
  ['region_used_search_capacity','daily_peak_search_capacity','percent','region'],['region_avg_used_search_capacity','daily_average_search_capacity','percent','region'],
  ['total_used_search_capacity','daily_peak_search_capacity','percent','scalar'],['total_avg_used_search_capacity','daily_average_search_capacity','percent','scalar'],
  ['degraded_queries_ssd_used_queries_impacted','daily_degraded_query_share','percent','ssd'],
  ['degraded_queries_ssd_used_seconds_impacted','daily_degraded_seconds_share','percent','ssd'],
  ['degraded_queries_max_capacity_queries_impacted','daily_degraded_query_share','percent','capacity'],
  ['degraded_queries_max_capacity_seconds_impacted','daily_degraded_seconds_share','percent','capacity']
] as const
export {algoliaCoreSelector,algoliaSupplementalSelector} from '../../plugin-sdk/src/algolia-reads.ts'
const performanceMetrics:ProviderMetric[]=performanceFields.filter(([,key],i,all)=>all.findIndex(r=>r[1]===key)===i)
  .map(([field,key,unit])=>[key,unit,field==='queries_above_last_ms_processing_time'?'period_total':'gauge'])
export const indexFields=[
  ['entries','index_records','count'],['dataSize','index_data_size','bytes'],['fileSize','index_file_size','bytes'],
  ['lastBuildTimeS','index_last_build_seconds','seconds'],['numberOfPendingTasks','index_pending_tasks','count']
] as const
const metrics:ProviderMetric[]=[...coreFields.map(([,id,unit,kind]):ProviderMetric=>[id,unit,kind]),
  ['daily_billed_search_requests','requests','period_total'],['daily_operation_count','requests','period_total'],
  ['daily_query_suggestions_operations_by_type','requests','period_total'],['daily_insights_operations','requests','period_total'],
  ...performanceMetrics,['visible_indices','count','gauge'],['index_listed','count','gauge'],['index_has_pending_task','count','gauge'],['index_virtual','count','gauge'],['index_replica_count','count','gauge'],...indexFields.map(([,id,unit]):ProviderMetric=>[id,unit,'gauge'])]
export const algoliaDefinition:ProviderDefinition={
  id:'algolia',name:'Algolia',category:'developer_tools',origin:'https://usage.algolia.com',docsUrl:algoliaDocs,
  capabilities:['usage'],auth:'api_key',risk:'read_only',history:'day',resources:true,maxRequests:14,
  fields:[{id:'applicationId',kind:'text',labelKey:'applicationId',required:true},{id:'apiKey',kind:'secret',labelKey:'apiKey',required:false},
    {id:'indexApiKey',kind:'secret',labelKey:'indexApiKey',required:false}],
  metrics,metadata:Object.fromEntries(metrics.map(([id,,kind])=>{
    const daily=id.startsWith('daily_')
    const aggregation=kind==='period_total'?'sum':id.startsWith('daily_peak_')?'max':
      daily&&(id.includes('processing_time')||id.includes('degraded_')||id.includes('average_'))?'none':'last'
    return [id,{scope:'resource',grain:daily?'daily':'instant',history:daily,aggregation,sourceDocsUrl:daily?algoliaDocs:indexDocs}]
  }))
}

export function algoliaHistoryFloor(now:number):string{
  const today=new Date(now)
  const first=new Date(Date.UTC(today.getUTCFullYear(),today.getUTCMonth()-42,1))
  const lastDay=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate()
  first.setUTCDate(Math.min(today.getUTCDate(),lastDay))
  return first.toISOString().slice(0,10)
}
