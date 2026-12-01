import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

export const bad=():never=>{throw new ProviderError('invalid_response')}
const scope=(resourceId:string)=>({resourceId,coverage:'resource' as const})
const count=(v:unknown)=>{
 if(!(v instanceof JsonNumber))bad()
 const result=decimal(v,true)
 if(BigInt(result)>BigInt(Number.MAX_SAFE_INTEGER))bad()
 return result
}
function credits(v:unknown){
 if(!(v instanceof JsonNumber))bad()
 const result=decimal(v)
 if(result.startsWith('-'))bad()
 return result
}
function row(v:unknown){
 const r=object(v)
 for(const [key,value] of Object.entries(r)){
  const k=key.toLowerCase().replace(/[^a-z]/g,'')
  if(['partial','ispartial','truncated','istruncated','incomplete','isincomplete','hasmore','hasnext','hasnextpage','more'].includes(k)&&value!==false)bad()
  if(['ok','success','issuccess','iscomplete','complete','completed'].includes(k)&&value!==true)bad()
  if(['next','nextcursor','nextpage','nextpagetoken','continuationtoken','cursor','pagination','paging','links','link','errors','errorcode'].includes(k)&&value!=null)bad()
 }
 return r
}
function list(v:unknown){
 if(!Array.isArray(v))bad()
 const rows=v as unknown[]
 if(rows.length>1000)throw new ProviderError('response_too_large')
 return rows
}
function past(v:unknown,at:string){
 const time=instant(v)
 if(time>at)bad()
 return time
}
export function projectId(v:unknown){
 const value=v instanceof JsonNumber?count(v):v
 if(typeof value!=='string'||!/^[1-9]\d{0,15}$/.test(value)||BigInt(value)>BigInt(Number.MAX_SAFE_INTEGER))return bad()
 return value
}
const planNames=new Set(['free','hobby','startup','business','scaling','professional','advanced','enterprise'])
export function account(raw:unknown,at:string):RawMetric[]{
 const r=row(raw),out:RawMetric[]=[]
 if(r.error!=null||r.status!==undefined||r.message!==undefined)bad()
 const start=r.subscriptionDate==null?undefined:past(r.subscriptionDate,at)
 for(const [field,key] of [['requestCount','request_count'],['failedRequestCount','failed_requests'],['concurrentRequests','concurrent_requests'],['requestLimit','request_limit'],['concurrencyLimit','concurrency_limit'],['burst','burst_requests']] as const){
  if(r[field]===undefined)continue
  const cycle=['requestCount','failedRequestCount','requestLimit'].includes(field)
  out.push([key,count(r[field]),cycle&&start?{periodStart:start}:{}])
 }
 if(r.creditsLeft!==undefined)out.push(['remaining_credits',credits(r.creditsLeft)])
 if(typeof r.plan==='string'&&planNames.has(r.plan.toLowerCase()))out.push(['plan_selected','1',scope('plan/'+r.plan.toLowerCase())])
 if(!out.length)bad()
 return out
}
export type Inventory={points:RawMetric[];ids:string[];stateMetric?:string}
function unique(ids:Set<string>,id:string){
 if(ids.has(id))bad()
 ids.add(id)
}
const parserId=/^[a-z0-9]{8}(?:-[a-z0-9]{4}){3}-[a-z0-9]{12}$/i
const jobIdPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export function parsers(raw:unknown,at:string):Inventory{
 const ids=new Set<string>(),points:RawMetric[]=[]
 let statesComplete=true
 for(const item of list(raw)){
  const r=row(item)
  if(typeof r.id!=='string'||!parserId.test(r.id))bad()
  const id=(r.id as string).toLowerCase(),root='parser/'+id
  unique(ids,id)
  if(r.generated_at!=null)past(r.generated_at,at)
  if(r.status!==undefined){
   if(!['GENERATING','FINISHED','FAILED'].includes(String(r.status)))bad()
   points.push(['parser_state','1',scope(root+'/state/'+String(r.status).toLowerCase())])
  }else statesComplete=false
  if(r.version!==undefined)points.push(['parser_version',count(r.version),scope(root)])
 }
 points.unshift(['parsers',String(ids.size)])
 return {points,ids:[...ids],stateMetric:statesComplete?'parser_state':undefined}
}
export function projects(raw:unknown,at:string):Inventory{
 const ids=new Set<string>(),points:RawMetric[]=[]
 for(const item of list(raw)){
  const r=row(item),id=projectId(r.id)
  if(r.error!=null)bad()
  unique(ids,id)
  if(r.createdAt!=null)past(r.createdAt,at)
  if(r.schedulingEnabled!==undefined){
   if(typeof r.schedulingEnabled!=='boolean')bad()
   points.push(['project_scheduling_enabled',r.schedulingEnabled?'1':'0',scope('project/'+id)])
  }
 }
 points.unshift(['projects',String(ids.size)])
 return {points,ids:[...ids].sort((a,b)=>a.length-b.length||a.localeCompare(b))}
}
const jobFields=[['credits','job_credits'],['successfulTasks','job_successful_tasks'],['failedTasks','job_failed_tasks'],['inProgressTasks','job_in_progress_tasks'],['inProgressTasksWithAttempts','job_in_progress_tasks_with_attempts'],['cancelledTasks','job_cancelled_tasks']] as const
const jobStates=['started','finalizing','completed','error','cancelling','cancelled','running','finished','failed']
export function jobs(raw:unknown,project:string,at:string):Inventory{
 const ids=new Set<string>(),points:RawMetric[]=[],prefix='project/'+project+'/job/'
 let statesComplete=true
 for(const item of list(raw)){
  const r=row(item)
  if(projectId(r.projectId)!==project||typeof r.id!=='string'||!jobIdPattern.test(r.id)||r.error!=null)bad()
  const id=(r.id as string).toLowerCase(),root=prefix+id
  unique(ids,id)
  const start=r.createdAt==null?undefined:past(r.createdAt,at),end=r.finishedAt==null?undefined:past(r.finishedAt,at)
  if(start&&end&&end<start)bad()
  if(r.status!==undefined){
   if(typeof r.status!=='string'||!jobStates.includes(r.status))bad()
   points.push(['job_state','1',scope(root+'/state/'+r.status)])
  }else statesComplete=false
  for(const [field,key] of jobFields){
   if(r[field]!==undefined)points.push([key,field==='credits'?credits(r[field]):count(r[field]),scope(root)])
  }
  if(start&&end){
   const seconds=decimal(String((Date.parse(end)-Date.parse(start))/1000))
   points.push(['job_duration_seconds',seconds,{...scope(root),...(start<end?{periodStart:start,periodEnd:end}:{})}])
  }
 }
 points.unshift(['project_jobs',String(ids.size),scope('project/'+project)])
 return {points,ids:[...ids],stateMetric:statesComplete?'job_state':undefined}
}
