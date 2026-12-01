import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {activityKeys,dailyKeys,limitKeys,liveKeys} from './definition.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function row(raw:unknown,keys?:readonly string[]){
 const r=object(raw)
 for(const k of Object.keys(r)){
  if(keys&&!keys.includes(k))invalid()
  const normalized=k.replace(/[-_]/g,'').toLowerCase()
  if(/^(error.*|warnings?|messages?|statuscode|partial.*|(?:is)?(?:incomplete|partial|truncated)|next.*|hasmore|hasnext.*|pagination|pager|cursor|totalcount|pagecount|pages|pageinfo)$/.test(normalized)||
   /^(?:is)?(?:success|complete)$/.test(normalized)&&r[k]!==true)invalid()
 }
 return r
}
function uuid(raw:unknown){
 if(typeof raw!=='string'||! /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(raw))return invalid()
 return raw.replaceAll('-','').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')
}
function amount(raw:unknown,count:boolean){
 if(!(raw instanceof JsonNumber))return invalid()
 const value=decimal(raw,count)
 if(value.startsWith('-')||value.length>64)invalid()
 return value
}
export function sauceIdentity(raw:unknown,username:string){
 const r=row(raw)
 if(r.auth_method!=='basic'||r.username!==username)return invalid()
 return uuid(r.organization)
}
export function sauceLive(raw:unknown,asOf:string){
 const r=row(raw),scopes=row(r.concurrency),org=row(scopes.organization)
 if(r.timestamp!=null&&Number(amount(r.timestamp,false))>Date.parse(asOf)/1000)invalid()
 const organization=org.id!=null?uuid(org.id):undefined,points:RawMetric[]=[]
 function add(scope:Record<string,unknown>,prefix:string,resourceId:string){
  const current=scope.current==null?{}:row(scope.current),allowed=scope.allowed==null?{}:row(scope.allowed)
  const values=[current.mac_vms,current.vms,allowed.mac_vms,allowed.vms,allowed.rds]
  for(const [i,v] of values.entries())if(v!=null)points.push([prefix+liveKeys[i],amount(v,true),{resourceId}])
 }
 add(org,'','account')
 if(!points.length)invalid()
 if(scopes.team!=null){const team=row(scopes.team);if(team.id!=null)add(team,'team_','team/'+uuid(team.id))}
 return {organization,points}
}
export function sauceDay(day:string){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day))return invalid()
 const periodStart=instant(day+'T00:00:00Z',true)
 return {reportedDate:day,periodStart,periodEnd:new Date(Date.parse(periodStart)+86400000).toISOString()}
}
const kinds={vdc:['virtual_machine','mac_virtual_machine','mac_arm_virtual_machine','android_arm_virtual_machine','total_virtual_machine'],
 rdc:['private_real_device','public_real_device','total_real_device']}
export type SauceCloud=keyof typeof kinds
export function sauceUsage(raw:unknown,org:string,region:string,cloud:SauceCloud,day:string,current:boolean){
 const root=row(raw,['by_org']),scope=row(root.by_org,['org_id','data']),period=sauceDay(day),days=new Set<string>(),points:RawMetric[]=[]
 if(uuid(scope.org_id)!==org||!Array.isArray(scope.data)||scope.data.length>2)return invalid()
 for(const sample of scope.data){
  const bucket=row(sample,['time','values'])
  if(typeof bucket.time!=='string'||!/^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.0{1,9})?(?:Z|\+00:00))?$/.test(bucket.time))invalid()
  const date=bucket.time.slice(0,10)
  if(days.has(date)||date!==day&&date!==period.periodEnd.slice(0,10)||!Array.isArray(bucket.values))invalid()
  days.add(date);if(date!==day)continue
  const resources=new Set<string>()
  for(const item of bucket.values){
   const r=row(item,['resource_type','concurrency','limits']),kind=r.resource_type
   if(typeof kind!=='string'||!kinds[cloud].includes(kind)||resources.has(kind))invalid()
   resources.add(kind)
   const resourceId=`region/${region}/organization/${org}/${cloud}/${kind}`,details={resourceId,...period},c=row(r.concurrency,['max','min','max_org_concurrency_team_share'])
   const max=c.max==null?undefined:amount(c.max,true),min=c.min==null?undefined:amount(c.min,true)
   if(max!==undefined&&min!==undefined&&BigInt(min)>BigInt(max))invalid()
   if(max!==undefined)points.push([dailyKeys[0],max,details])
   if(min!==undefined)points.push([dailyKeys[1],min,details])
   if(c.max_org_concurrency_team_share!=null){
    if(!Array.isArray(c.max_org_concurrency_team_share)||c.max_org_concurrency_team_share.length>256)invalid()
    const teams=new Set<string>()
    for(const team of c.max_org_concurrency_team_share){
     const t=row(team,['team_id','pct','avg_concurrency']),id=uuid(t.team_id),teamDetails={...details,resourceId:resourceId+'/team/'+id}
     if(teams.has(id))invalid();teams.add(id)
     if(t.pct!=null){const pct=amount(t.pct,false);if(BigInt(pct.split('.')[0]!)>100n||pct.startsWith('100.'))invalid();points.push([dailyKeys[2],pct,teamDetails])}
     if(t.avg_concurrency!=null)points.push([dailyKeys[3],amount(t.avg_concurrency,false),teamDetails])
    }
   }
   if(current&&r.limits!=null){
    const fields=['total','resource','total_original','resource_original'],limits=row(r.limits,fields)
    for(const [i,key] of fields.entries())if(limits[key]!=null)points.push([limitKeys[i]!,amount(limits[key],true),{resourceId}])
   }
  }
 }
 return points
}
export async function sauceActivity(raw:unknown,region:string,day:string){
 const series=Object.entries(row(raw)),period=sauceDay(day),points:RawMetric[]=[]
 if(series.length>256)throw new ProviderError('response_too_large')
 const fields=['jobs','minutes','ccy_exec_peak','ccy_exec_mean']
 for(const [key,value] of series){
  if(!key.length||key.length>512)invalid()
  const s=row(value,['datestamp',...fields]),dates=s.datestamp
  if(!Array.isArray(dates)||dates.length>2||new Set(dates).size!==dates.length||dates.some(d=>d!==day&&d!==period.periodEnd.slice(0,10)))invalid()
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('sauce/activity/v1/'+region+'\u0000'+key))
  const resourceId='region/'+region+'/activity/'+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join(''),index=dates.indexOf(day)
  for(const [i,field] of fields.entries()){
   const a=s[field];if(a==null)continue
   if(!Array.isArray(a)||a.length!==dates.length)invalid()
   if(index!==-1&&a[index]!=null)points.push([activityKeys[i]!,amount(a[index],i===0||i===2),{resourceId,reportedDate:day,coverage:'resource'}])
  }
 }
 return points
}
