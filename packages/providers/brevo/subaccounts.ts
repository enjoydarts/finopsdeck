import {ProviderError,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import {observations} from '../src/observations.ts'
import type {RawMetric} from '../src/collectors.ts'
import {brevoSources,subaccountDimensions,subaccountPlanMetrics} from './definition.ts'
import {invalid,number,report} from './data.ts'

const pageSize=4
const inventoryId=brevoSources.inventory
const detailMetricIds=subaccountPlanMetrics.map(([key])=>'brevo.'+key)
const prefix='subaccount/'
const positiveLong=/^[1-9]\d{0,18}$/
const maximumLong=9223372036854775807n
function rawId(value:unknown){
  const id=number(value)
  if(!positiveLong.test(id)||BigInt(id)>maximumLong)throw invalid()
  return id
}
export function initialSubaccountCursor(master:unknown){
  return 'brevo-sub/'+rawId(report(master).id)+'/0/-'
}
function parseCursor(cursor:string){
  const m=/^brevo-sub\/([1-9]\d{0,18})\/(0|[1-9]\d{0,8})\/(-|[1-9]\d{0,8})$/.exec(cursor)
  if(!m||BigInt(m[1]!)>maximumLong)throw new ProviderError('unsupported_cursor')
  const offset=Number(m[2]),count=m[3]==='-'?undefined:Number(m[3])
  if(offset%pageSize!==0||(!offset)!==(count===undefined)||count!==undefined&&offset>=count)throw new ProviderError('unsupported_cursor')
  return {master:m[1]!,offset,count}
}
function readPlan(value:unknown,id:string):RawMetric[]{
  const row=report(value)
  if(row.id!==undefined&&rawId(row.id)!==id)throw invalid()
  if(row.planInfo===undefined)return []
  const plan=report(row.planInfo),result:RawMetric[]=[]
  for(const [group,field,metric] of subaccountDimensions){
    if(plan[group]===undefined)continue
    const family=report(plan[group])
    if(family[field]===undefined)continue
    const quota=report(family[field])
    for(const axis of ['quantity','remaining'] as const){
      if(quota[axis]!==undefined)result.push(['subaccount_'+metric+'_'+axis,number(quota[axis]),{resourceId:prefix+id}])
    }
  }
  return result
}
const errorOf=(cause:unknown)=>cause instanceof ProviderError?cause:invalid()
export async function collectSubaccounts(manifest:Manifest,cursor:string,read:(path:string)=>Promise<unknown>,clock:()=>string):Promise<CollectionPage>{
  const state=parseCursor(cursor)
  try{
    const row=report(await read('/v3/corporate/subAccount?limit=4&offset='+state.offset))
    const count=Number(number(row.count))
    if(!Number.isSafeInteger(count)||count>999_999_999||state.count!==undefined&&count!==state.count||
      !Array.isArray(row.subAccounts)||row.subAccounts.length!==Math.min(pageSize,count-state.offset))throw invalid()
    const ids=new Set<string>()
    const entries=row.subAccounts.map(v=>{
      const child=report(v),id=rawId(child.id)
      if(ids.has(id)||typeof child.active!=='boolean')throw invalid()
      ids.add(id)
      return {id,active:child.active}
    })
    const reports=await Promise.all(entries.map(async({id})=>{
      const resourceId=prefix+id,source=resourceId+'/'+brevoSources.child
      try{
        const values=readPlan(await read('/v3/corporate/subAccount/'+id),id)
        return {values,source:{id:source,status:values.length?'available' as const:'no_data' as const},resourceId}
      }catch(cause){
        const failure=errorOf(cause)
        return {values:[],source:{id:source,status:'unavailable' as const,error:failure.code},failure,resourceId}
      }
    }))
    const failures=reports.flatMap(r=>r.failure?[r.failure]:[])
    const transient=failures.find(e=>e.code==='rate_limited')??failures.find(e=>e.code==='timeout'||e.code==='upstream_error')
    const retryAt=Math.max(0,...failures.map(e=>e.retryAt??0))||undefined
    const sources=[{id:inventoryId,status:entries.length?'available' as const:'no_data' as const},...reports.map(r=>r.source)]
    if(transient)return {observations:[],error:transient.code,retryAt,sources}
    const all:RawMetric[]=entries.map(({id,active})=>['subaccount_active',active?'1':'0',{resourceId:prefix+id}])
    all.push(...reports.flatMap(r=>r.values))
    const nextOffset=state.offset+entries.length
    return {observations:all.length?observations({manifest,resourceId:'account',asOf:clock()},all):[],sources,
      resources:entries.map(({id})=>({id:prefix+id,name:prefix+id})),refreshMetricIds:[],
      refreshResourceMetrics:reports.filter(r=>!r.failure).map(({resourceId})=>({resourceId,metricIds:detailMetricIds})),
      ...(nextOffset<count?{nextCursor:'brevo-sub/'+state.master+'/'+nextOffset+'/'+count}:{completedResourcePrefixes:[prefix]}),
      ...(failures.length?{error:failures[0]!.code}:{})}
  }catch(cause){
    const error=errorOf(cause)
    return {observations:[],error:error.code,retryAt:error.retryAt,sources:[{id:inventoryId,status:'unavailable',error:error.code}]}
  }
}
