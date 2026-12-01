import {createProviderHttp,decimal,instant,JsonNumber,object,ProviderError,validateCredentials,
  type CollectionPage,type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {circleciInsightsPath,circleciOrganizationPath} from '../../plugin-sdk/src/circleci.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'

const invalid=()=>new ProviderError('invalid_response')
const orgSource='circleci-org-insights',projectSource='circleci-project-insights',identitySource='circleci-organization'
const fields=[
  ['total_runs','runs'],['total_duration_secs','duration'],['total_credits_used','credits'],['success_rate','success_rate']
] as const
const orgKeys=[...fields.map(([,k])=>'recent_'+k),'recent_throughput','recent_trend_percent_of_previous']
const projectKeys=[...fields.map(([,k])=>'recent_project_'+k),'recent_project_trend_percent_of_previous','insights_project_count']
function record(value:unknown) {
  const row=object(value)
  for(const [k,v] of Object.entries(row)){
    const key=k.replaceAll('_','').toLowerCase()
    if(/^(errors?|errormessage|message|(?:is)?(?:partial|incomplete|truncated)|next.*|hasmore|hasnextpage|continuationtoken|pagination|pageinfo|cursor|meta)$/.test(key) ||
      /^(?:is)?(?:success|complete|ok)$/.test(key) && v!==true)throw invalid()
  }
  return row
}
function number(value:unknown,integer=false) {
  if(!(value instanceof JsonNumber))throw invalid()
  const n=decimal(value,integer)
  if(integer && BigInt(n)>9223372036854775807n)throw invalid()
  return n
}
const vcsType=(vcs:string)=>vcs==='gh'?'github':vcs==='bb'?'bitbucket':vcs
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
function organization(value:unknown,keys:Readonly<Record<string,string>>) {
  const row=record(value)
  if(typeof row.slug!=='string' || typeof row.id!=='string' || !uuid.test(row.id) ||
    typeof row.name!=='string' || !row.name.trim())throw invalid()
  const [prefix,org,...extra]=row.slug.split('/')
  const provider=vcsType(keys.vcs!)
  if(extra.length || !prefix || org!==keys.organization || vcsType(prefix)!==provider ||
    typeof row.vcs_type!=='string' || !['github','bitbucket','circleci'].includes(row.vcs_type) ||
    (provider!=='circleci' && row.vcs_type!==provider) ||
    (provider==='circleci' && uuid.test(org!) && org!.toLowerCase()!==row.id.toLowerCase()))throw invalid()
  return 'organization/'+row.id.toLowerCase()
}
function projectName(value:unknown) {
  if(typeof value!=='string' || !value || value.trim()!==value || !value.isWellFormed() || /[\u0000-\u001f\u007f]/.test(value))throw invalid()
  return value
}
function percentage(ratio:string) {
  return decimal(ratio+'e2')
}
function scopedSummary(value:unknown,resourceId:string,project:boolean):RawMetric[] {
  const row=record(value),metrics=record(row.metrics)
  const prefix=project?'recent_project_':'recent_'
  const details={resourceId,coverage:project?'resource':'account',completeness:'unknown'} as const
  const result:RawMetric[]=[]
  for(const [field,key] of fields) {
    const ratio=key==='success_rate'
    let n=number(metrics[field],!ratio)
    if(ratio){
      if(n.startsWith('-') || (n!=='1' && n!=='0' && !n.startsWith('0.')))throw invalid()
      n=percentage(n)
    }
    result.push([prefix+key,n,{...details,quality:key==='credits'?'estimated':'actual'}])
  }
  if(!project){
    const throughput=number(metrics.throughput)
    if(throughput.startsWith('-'))throw invalid()
    result.push(['recent_throughput',throughput,details])
  }
  const trends=record(row.trends)
  for(const field of [...fields.map(([name])=>name),...(!project?['throughput']:[])]){
    const ratio=number(trends[field])
    if(ratio==='-1')continue
    if(ratio.startsWith('-'))throw invalid()
    result.push([prefix+'trend_percent_of_previous',percentage(ratio),{...details,resourceId:resourceId+'/trend/'+field,
      quality:field==='total_credits_used'?'estimated':'actual'}])
  }
  return result
}
function projects(row:Record<string,unknown>,ctx:ReadContext) {
  if(!Array.isArray(row.org_project_data) || (row.all_projects!==null && !Array.isArray(row.all_projects)))throw invalid()
  const inventory=row.all_projects===null?undefined:new Set(row.all_projects.map(projectName))
  if(inventory && Array.isArray(row.all_projects) && inventory.size!==row.all_projects.length)throw invalid()
  const metrics:RawMetric[]=[],seen=new Set<string>()
  for(const raw of row.org_project_data){
    const project=record(raw),name=projectName(project.project_name)
    if(seen.has(name) || inventory && !inventory.has(name))throw invalid()
    seen.add(name)
    metrics.push(...scopedSummary(project,ctx.resourceId+'/project/'+encodeURIComponent(name),true))
  }
  if(inventory)metrics.push(['insights_project_count',String(inventory.size),{resourceId:ctx.resourceId,coverage:'account',completeness:'unknown'}])
  return metrics
}
export const circleciInsights:Adapter={auth:'bearer',path:circleciInsightsPath,source:orgSource,
  decode:(payload,ctx)=>scopedSummary(record(payload).org_data,ctx.resourceId,false)}
export async function collectCircleCIPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch,receivedAt?:()=>string):Promise<CollectionPage>{
  validateCredentials(manifest,credentials)
  const sources:CollectionSource[]=[],errors:ProviderError[]=[],points:ProviderObservation[]=[],refreshMetricIds:string[]=[]
  function failed(id:string,cause:unknown){
    const error=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
    errors.push(error);sources.push({id,status:'unavailable',error:error.code})
  }
  const read=async(path:string)=>{
    const payload=await createProviderHttp(manifest,{path,auth:'bearer'},credentials,fetcher,undefined,asOf).get()
    return {row:record(payload),receipt:receivedAt?instant(receivedAt(),true):asOf}
  }
  const [identity,insights]=await Promise.allSettled([read(circleciOrganizationPath),read(circleciInsightsPath)])
  let resourceId:string
  if(identity.status==='fulfilled'){
    try{
      resourceId=organization(identity.value.row,credentials)
      sources.push({id:identitySource,status:'available'})
    }catch(e){
      failed(identitySource,e);failed(orgSource,e);failed(projectSource,e)
      throw new ProviderError('invalid_response',undefined,undefined,sources)
    }
  }else{
    failed(identitySource,identity.reason)
    const reason=insights.status==='rejected'?insights.reason:identity.reason
    failed(orgSource,reason)
    failed(projectSource,reason)
    const error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='timeout'||e.code==='upstream_error')??errors[0]!
    throw new ProviderError(error.code,error.retryAt,error.httpStatus,sources)
  }
  if(insights.status==='fulfilled'){
    const {row,receipt}=insights.value,ctx={manifest,asOf:receipt,resourceId}
    const portions=[[orgSource,orgKeys,()=>circleciInsights.decode(row,ctx)],
      [projectSource,projectKeys,()=>projects(row,ctx)]] as const
    for(const [id,keys,decode] of portions){
      try{
        const metrics=decode()
        if(metrics.length)points.push(...observations(ctx,metrics))
        sources.push({id,status:metrics.length?'available':'no_data'})
        refreshMetricIds.push(...keys.map(key=>'circleci.'+key))
      }catch(e){failed(id,e)}
    }
  }else{
    failed(orgSource,insights.reason);failed(projectSource,insights.reason)
  }
  const error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='timeout'||e.code==='upstream_error')??errors[0]
  if(error && !sources.some(s=>s.status!=='unavailable'))throw new ProviderError(error.code,error.retryAt,error.httpStatus,sources)
  return {observations:points,sources,refreshMetricIds,...(error?{error:error.code,retryAt:error.retryAt}:{})}
}
