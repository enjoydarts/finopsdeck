import {instant} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {checked,envelope,invalid,natural,rows} from './data.ts'

const unlimited='9223372036854775807'
function integer64(v:unknown){
  const n=natural(v)
  if(n.length>19||n.length===19&&n>unlimited)return invalid()
  return n
}
function policyKey(value:unknown,seen:Set<string>){
  if(typeof value!=='string'||!/^[a-z][a-z0-9_]{0,63}$/.test(value)||seen.has(value))return invalid()
  seen.add(value);return value
}
function observed(value:unknown,receipt:string){
  const t=instant(value)
  if(t>receipt)return invalid()
  return t
}
type Identity={ws:string;org:string}
export function quotas(body:unknown,id:Identity,receipt:string):RawMetric[]{
  const parent=envelope(body,['configuration','data']),points:RawMetric[]=[],seen=new Set<string>()
  if(!['available','unavailable'].includes(String(parent.configuration)))return invalid()
  for(const raw of rows(parent.data)){
    const row=checked(raw),key=policyKey(row.key,seen)
    if(row.type!=='integer'&&row.type!=='boolean')continue
    const org='organization/'+id.org+'/quota/'+key,ws='workspace/'+id.ws+'/quota/'+key
    const unit=row.unit
    if(row.type==='boolean'){
      if(unit!==null)return invalid()
      for(const [where,val] of [[ws,row.limit],[org,row.organization_limit]] as const){
        const n=natural(val);if(n!=='0'&&n!=='1')return invalid()
        points.push(['quota_switch',n,{resourceId:where,coverage:'resource'}])
      }
      continue
    }
    if(unit!=='count'&&unit!=='bytes'&&unit!=='days')continue
    if(row.kind!=='value'&&row.kind!=='counted')return invalid()
    if(row.kind==='value'&&unit==='count')continue // A count-valued setting can also express a percentage or multiple.
    for(const [where,val] of [[ws,row.limit],[org,row.organization_limit]] as const){
      const n=integer64(val),unbounded=n===unlimited
      points.push(['quota_'+unit+'_limit',unbounded?'0':n,{resourceId:where,coverage:'resource',quotaLimitKind:unbounded?'unlimited':'finite'}])
    }
    if(row.kind==='value'){if(row.usage!==null)return invalid();continue}
    const usage=checked(row.usage)
    if(usage.organization_used!==null||usage.organization_remaining!==null||usage.remaining!==null)return invalid()
    if(usage.status!=='available'&&usage.status!=='unavailable')return invalid()
    if(usage.status==='unavailable'){
      if(usage.workspace_remaining!=null||usage.workspace_used!=null)return invalid()
      continue
    }
    const details={resourceId:ws,coverage:'resource' as const,providerUpdatedAt:observed(usage.observed_at,receipt)}
    points.push(['quota_'+unit+'_used',integer64(usage.workspace_used),details])
    if(usage.workspace_remaining!=null){
      if(row.limit_source!=='manual'&&row.limit_source!=='automatic')return invalid()
      points.push(['quota_'+unit+'_remaining',integer64(usage.workspace_remaining),details])
    }
  }
  return points
}
export function rates(body:unknown,id:Identity,receipt:string):RawMetric[]{
  const points:RawMetric[]=[],seen=new Set<string>()
  for(const raw of rows(envelope(body,['data']).data)){
    const row=checked(raw),key=policyKey(row.key,seen)
    if(typeof row.unit!=='string'||!/^[a-z][a-z_]{0,31}$/.test(row.unit))return invalid()
    const seconds=natural(row.window_seconds)
    if(seconds==='0'||seconds.length>9)return invalid()
    const suffix='/rate/'+key+'/'+row.unit+'/'+seconds+'s'
    const org='organization/'+id.org+suffix,ws='workspace/'+id.ws+suffix
    for(const [where,rawLimit] of [[org,row.organization_limit],[ws,row.limit]] as const){
      const n=natural(rawLimit)
      if(n==='0')return invalid()
      points.push(['rate_limit',n,{resourceId:where,coverage:'resource'}],['rate_window',seconds,{resourceId:where,coverage:'resource'}])
    }
    const usage=checked(row.usage)
    if(usage.status==='unavailable'){
      if(['organization_remaining','workspace_remaining','organization_limit','workspace_limit','resets_in_seconds'].some(k=>usage[k]!=null))return invalid()
      continue
    }
    if(usage.status!=='available')return invalid()
    const measured=observed(usage.observed_at,receipt),reset=natural(usage.resets_in_seconds)
    if(BigInt(reset)>BigInt(seconds))return invalid()
    const resetAt=new Date(Date.parse(measured)+Number(reset)*1000).toISOString()
    for(const [where,remaining,limit] of [[org,usage.organization_remaining,usage.organization_limit],[ws,usage.workspace_remaining,usage.workspace_limit]] as const){
      if(remaining==null){if(where===org)return invalid();continue}
      if(where===ws&&checked(row.attribution).status!=='ready')return invalid()
      const n=natural(remaining)
      if(BigInt(n)>BigInt(natural(limit)))return invalid()
      points.push(['rate_remaining',n,{resourceId:where,coverage:'resource',providerUpdatedAt:measured,resetAt}])
    }
  }
  return points
}
