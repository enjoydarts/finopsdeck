import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {appKeys,planKeys,poolKeys} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
function array(v:unknown,limit:number):unknown[]{
 if(!Array.isArray(v))invalid()
 if(v.length>limit)throw new ProviderError('response_too_large')
 return v
}
function record(v:unknown,allowed:readonly string[]){
 const row=object(v)
 if(Object.keys(row).some(k=>!allowed.includes(k)))invalid()
 return row
}
function number(v:unknown,integer=true){
 if(!(v instanceof JsonNumber))invalid()
 const value=decimal(v,integer)
 if(value.startsWith('-'))invalid()
 return value
}
function optional(row:Record<string,unknown>,fields:readonly string[],keys:readonly string[]):RawMetric[]{
 const out:RawMetric[]=[]
 for(const [i,key] of keys.entries()){const value=row[fields[i]!];if(value!==undefined&&value!==null)out.push([key,number(value)])}
 if(!out.length)invalid()
 return out
}
const planFields=['parallel_sessions_running','parallel_sessions_max_allowed','queued_sessions','queued_sessions_max_allowed','team_parallel_sessions_max_allowed']
export function readPlan(raw:unknown,app=false){
 const row=record(raw,['automate_plan',...(app?['terminal_access']:[]),...planFields])
 const points=optional(row,planFields,app?appKeys:planKeys)
 if(app&&(row.terminal_access==='Public'||row.terminal_access==='Private')){
  points.push(['app_private_device_access',row.terminal_access==='Private'?'1':'0'])
 }
 return points
}
export function readJs(raw:unknown):RawMetric[]{
 const row=record(raw,['used_time','total_available_time','running_sessions','sessions_limit']),out:RawMetric[]=[]
 if(row.used_time!=null)out.push(['js_used_seconds',number(row.used_time,false)])
 if(row.total_available_time!=null){
  const unlimited=row.total_available_time==='Unlimited Testing Time'
  if(!unlimited)out.push(['js_time_limit_seconds',number(row.total_available_time,false)])
  out.push(['js_time_unlimited',unlimited?'1':'0'])
 }
 if(row.running_sessions!=null)out.push(['js_running_sessions',number(row.running_sessions)])
 if(row.sessions_limit!=null)out.push(['js_session_limit',number(row.sessions_limit)])
 if(!out.length)invalid()
 return out
}
function token(v:unknown){
 if(typeof v!=='string'||!v.trim()||v.length>256||/[\x00-\x1f\x7f]/.test(v))invalid()
 return v
}
async function digest(prefix:string,v:string){
 const payload=new TextEncoder().encode('browserstack/'+prefix+'/v1\0'+v)
 const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',payload))
 return Array.from(hash,n=>n.toString(16).padStart(2,'0')).join('')
}
function nativeId(v:unknown){return v instanceof JsonNumber?number(v):token(v)}
function memberRows(raw:unknown,seen:Set<string>){
 let running=0n,queued=0n
 for(const value of array(raw,5000)){
  const row=record(value,['userId','userName','parallelsUsed','sessionQueued']),id=nativeId(row.userId)
  if(seen.has(id))invalid();seen.add(id)
  running+=BigInt(number(row.parallelsUsed));queued+=BigInt(number(row.sessionQueued))
 }
 return {running:running.toString(),queued:queued.toString()}
}
function summaryCount(v:unknown,stringAllowed:boolean){
 if(stringAllowed&&typeof v==='string'&&/^(0|[1-9]\d{0,30})$/.test(v))return decimal(v,true)
 return number(v)
}
export async function readPool(raw:unknown,start:string,end:string):Promise<RawMetric[]>{
 const root=record(raw,['meta','usageByUserId','usageByTeam']),meta=record(root.meta,['generatedAt','persona','summary'])
 token(meta.persona)
 const time=instant(meta.generatedAt),ms=Date.parse(time)
 if(ms<Date.parse(start)-1000||ms>Date.parse(end)||ms===Date.parse(end)&&typeof meta.generatedAt==='string'&&/\.\d{3}\d*[1-9]\d*(?:Z|[+-]\d\d:\d\d)$/.test(meta.generatedAt))invalid()
 const summaryFields=['totalParallelsUsed','maximumParallelsAllowed','totalQueuedSessions','maximumQueueAllowed'],summary=record(meta.summary,summaryFields)
 const details={resourceId:'app-automate/caller-pool',providerUpdatedAt:time}
 const out:RawMetric[]=summaryFields.map((field,i)=>[poolKeys[i]!,summaryCount(summary[field],i<2),details])
 if((root.usageByTeam===undefined)===(root.usageByUserId===undefined))invalid()
 const users=new Set<string>()
 if(root.usageByUserId!==undefined){memberRows(root.usageByUserId,users);return out}
 const teams=new Set<string>()
 for(const rawTeam of array(root.usageByTeam,1000)){
  const team=record(rawTeam,['teamId','teamName','maximumTeamParallelsAllowed','members'])
  const id=team.teamId===null?'unassigned':await digest('pool-team',nativeId(team.teamId))
  if(teams.has(id))invalid();teams.add(id)
  const scope={resourceId:'app-automate/pool-team/'+id,providerUpdatedAt:time},usage=memberRows(team.members,users)
  out.push(['team_running_sessions',usage.running,scope],['team_queued_sessions',usage.queued,scope])
  if(team.maximumTeamParallelsAllowed!=null)out.push(['team_allocated_parallels',number(team.maximumTeamParallelsAllowed),scope])
 }
 return out
}
export function teamPage(raw:unknown,n:number){
 const root=record(raw,['count','team_details','pagination']),meta=record(root.pagination,['current_page','per_page','total_pages','total_count'])
 const rows=array(root.team_details,1000),total=Number(number(meta.total_count)),size=Number(number(meta.per_page)),pages=Number(number(meta.total_pages)),count=Number(number(root.count))
 if(!Number.isSafeInteger(total)||size<1||size>1000||number(meta.current_page)!==String(n)||pages!==Math.ceil(total/size)&&!(total===0&&pages===1)||n>Math.max(1,pages))invalid()
 if(rows.length!==Math.min(size,total-(n-1)*size)||count!==rows.length&&count!==total)invalid()
 return {rows,total,size,pages}
}
const allocationProducts={
 licenses_allocated:['live','app_live','app_low_code_automation','accessibility_design_toolkit','testing_toolkit','requestly','bug_capture','app_accessibility_testing','low_code_automation','test_management','accessibility_testing','test_observability','central_scanner'],
 parallels_allocated:['automate','app_automate'],screenshots_allocated:['percy','app_percy']
}
const allocationKeys={licenses_allocated:'allocated_licenses',parallels_allocated:'allocated_parallels',screenshots_allocated:'allocated_screenshots'}
export async function readTeams(rows:unknown[]):Promise<RawMetric[]>{
 const out:RawMetric[]=[['visible_teams',String(rows.length)]],teamNames=new Set<string>(),shared=new Map<string,string>()
 for(const raw of rows){
  const team=record(raw,['name','created_at','licenses_allocated','parallels_allocated','screenshots_allocated','user_count','user_details']),name=token(team.name)
  if(teamNames.has(name))invalid();teamNames.add(name)
  const teamId='team/'+await digest('team-name',name)
  if(!Array.isArray(team.user_details))invalid()
  out.push(['team_members',number(team.user_count),{resourceId:teamId}])
  for(const [field,products] of Object.entries(allocationProducts)){
   const key=allocationKeys[field as keyof typeof allocationKeys]
   for(const [product,rawLimit] of Object.entries(record(team[field],products))){
    const limit=record(rawLimit,['type','val'])
    if(limit.type!=='Org'&&limit.type!=='Team')invalid()
    const id=(limit.type==='Org'?'shared-pool':teamId)+'/'+field.replace('_allocated','')+'/'+product
    const value=limit.val==='NA'||limit.val==='Unlimited'?limit.val:number(limit.val)
    if(limit.type==='Org'){
     if(shared.has(id)){if(shared.get(id)!==value)invalid();continue}
     shared.set(id,value)
    }
    if(value==='NA')continue
    if(value!=='Unlimited')out.push([key,value,{resourceId:id}])
    out.push(['allocation_unlimited',value==='Unlimited'?'1':'0',{resourceId:id}])
   }
  }
 }
 return out
}
