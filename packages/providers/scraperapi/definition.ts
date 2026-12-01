import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'
export const docs={
 account:'https://docs.scraperapi.com/account-management/credit-usage',
 sdk:'https://github.com/scraperapi/scraperapi-node-sdk/blob/53aee4a/src/ScraperAPIClient.ts',
 cli:'https://github.com/scraperapi/scraperapi-skills/blob/d1dd878/plugin/skills/scraperapi-cli/SKILL.md',
 parsers:'https://docs.scraperapi.com/ai-parser/endpoints/list-parsers',
 projects:'https://docs.scraperapi.com/data-pipeline/datapipeline-endpoints/endpoints-and-parameters',
 jobs:'https://docs.scraperapi.com/data-pipeline/datapipeline-endpoints/how-to-use'
} as const
const metrics:ProviderMetric[]=[
 ['request_count','requests','gauge'],['failed_requests','requests','gauge'],['concurrent_requests','requests','gauge'],
 ['request_limit','requests','limit'],['concurrency_limit','requests','limit'],['burst_requests','requests','gauge'],
 ['remaining_credits','credits','balance'],['plan_selected','count','gauge'],['parsers','count','gauge'],
 ['parser_state','count','gauge'],['parser_version','count','gauge'],['projects','count','gauge'],
 ['project_scheduling_enabled','count','gauge'],['project_jobs','count','gauge'],['job_state','count','gauge'],
 ['job_credits','credits','gauge'],['job_successful_tasks','count','gauge'],['job_failed_tasks','count','gauge'],
 ['job_in_progress_tasks','count','gauge'],['job_in_progress_tasks_with_attempts','count','gauge'],
 ['job_cancelled_tasks','count','gauge'],['job_duration_seconds','seconds','gauge']
]
const metadata:Record<string,ProviderMetricMetadata>={}
for(const [key] of metrics){
 const job=key.startsWith('job_')||key==='project_jobs',parser=key.startsWith('parser'),project=key.startsWith('project')
 const resource=key==='plan_selected'||job||key.startsWith('parser_')||key==='project_scheduling_enabled'
 metadata[key]={grain:'instant',aggregation:'last',...(key==='remaining_credits'?{semantic:'gauge'}:{}),scope:resource?'resource':'account',sourceDocsUrl:job?docs.jobs:parser?docs.parsers:project?docs.projects:['remaining_credits','plan_selected'].includes(key)?docs.cli:docs.sdk}
}
export const scraperapiDefinition:ProviderDefinition={
 id:'scraperapi',name:'ScraperAPI',category:'developer_tools',auth:'api_key',risk:'broad',resources:true,maxRequests:9,
 origin:['https://api.scraperapi.com','https://aiparser.scraperapi.com','https://datapipeline.scraperapi.com'],
 docsUrl:docs.account,capabilities:['usage','quota','balance','subscription'],scopes:['ScraperAPI account API key with access to reporting and scraping.'],
 metrics,metadata
}
